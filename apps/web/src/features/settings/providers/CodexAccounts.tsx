import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, type FormEvent } from "react";
import {
  requestProviderAccounts, type ProviderAccount, type ProviderAccountsResult, type ProviderAccountsUnavailable,
  type ProviderAccountsSignIn, type ProviderAccountsWrite, type UsageProviderState,
} from "@cairn/contract";
import { MAX_USAGE_MEASUREMENT_AGE_MS } from "@cairn/contract/fleet";
import { Button } from "../../../shared/ui/button.tsx";
import { Input } from "../../../shared/ui/input.tsx";
import { fileOnMain } from "../../../shared/repositoryFiles.ts";
import { AccountRow, ProviderAccounts } from "../../usage/index.tsx";
import { EditorButtons, RowActions } from "../github-access/credentialSection.tsx";
import { CodexSignIn, type Flow } from "./CodexSignIn.tsx";
import { listLine } from "./listLine.ts";

export const reasonText: Record<ProviderAccountsUnavailable, string | null> = {
  // These three have their own lines, see UsageRows.
  "not-configured": null,
  "not-in-gateway": null,
  "no-login": null,
  "wrong-machine": "usage is read from another machine",
  "port-mismatch": "usage port differs from codex-lb",
  "login-file-unusable": "no usable codex-lb login",
  "authentication-failed": "login refused",
  "read-failed": "read failed",
  "container-stopped": "Gateway is stopped",
  "too-large": "too many accounts",
  "invalid-inventory": "unexpected reply",
  moving: "Gateways are moving",
  unreachable: "gateway machine unreachable",
  unsupported: "gateway machine needs an update",
  "not-codex-lb": "codex-lb not on its port",
  "not-teamclaude": "TeamClaude not running",
  "name-hidden": "Name not allowed",
  "unknown-account": "Account not found",
  busy: "Busy",
  "write-refused": "Refused",
  "last-account": "Add another account first",
  "sign-in-not-needed": "Already signed in",
  "paste-refused": "Paste the whole code from this link",
  "sign-in-expired": "Code expired",
  "sign-in-denied": "Sign-in denied",
  "wrong-account": "Wrong account",
  "duplicate-account": "Duplicate account",
  "sign-in-failed": "Sign-in failed",
  "unsafe-link": "Not sent over this link",
  "key-present": "Remove the Gemini keys first",
};

const queryKey = ["settings", "provider-accounts", "codex"];

/** What a change came to, in a few words. A lost reply reads as not confirmed. */
export function writeNotice(request: ProviderAccountsWrite, result: ProviderAccountsResult | undefined): string {
  if (result?.status === "done") return request.op === "remove" ? "Removed" : "Renamed";
  return result?.status === "unavailable" ? reasonText[result.reason] ?? "Not set up" : "Not confirmed";
}

type Start = Exclude<ProviderAccountsSignIn, { op: "sign-in-status" }>;

/** What a sign-in came to. An added account is named when its row is on the page. */
function signInNotice(op: Start["op"], result: ProviderAccountsResult | undefined, added: string | undefined): string {
  if (result?.status === "done") return op === "sign-in" ? "Signed in" : added === undefined ? "Added" : `Added ${added}`;
  return result?.status === "unavailable" ? reasonText[result.reason] ?? "Not set up" : "Not confirmed";
}

export type Open = Readonly<{ handle: string; op: ProviderAccountsWrite["op"] }>;

export function AccountActions({ balancer, account, name, open, pending, starting, onOpen, onWrite, onSignIn }: Readonly<{
  balancer: "claude" | "codex" | "gemini"; account: ProviderAccount; name: string; open: Open | undefined; pending: boolean; starting: boolean;
  onOpen: (open: Open | undefined) => void; onWrite: (request: ProviderAccountsWrite) => void; onSignIn: () => void;
}>): React.JSX.Element {
  const { handle } = account;
  if (open?.handle === handle && open.op === "rename") {
    const rename = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const value = new FormData(event.currentTarget).get("label");
      const label = typeof value === "string" ? value.trim() : "";
      if (label === account.displayLabel) return onOpen(undefined);
      if (label !== "" && balancer !== "gemini") onWrite({ balancer, op: "rename", handle, label });
    };
    return (
      <form className="grid gap-2" onSubmit={rename}>
        <Input name="label" aria-label={`New name for ${name}`} defaultValue={account.displayLabel ?? ""} maxLength={80} required />
        <EditorButtons pending={pending || starting} onCancel={() => onOpen(undefined)} />
      </form>
    );
  }
  const confirming = open?.handle === handle && open.op === "remove";
  return (
    <>
      {confirming ? <p className="m-0 break-words">Remove {name}?</p> : null}
      {(account.accountState === "sign-in-required" || (balancer === "gemini" && account.accountState === "unknown")) && !confirming ? (
        <Button type="button" variant="outline" className="w-fit" disabled={pending || starting} onClick={onSignIn}>Sign in again</Button>
      ) : null}
      <RowActions confirming={confirming} pending={pending || starting} replaceLabel="Rename"
        onReplace={balancer === "gemini" ? undefined : () => onOpen({ handle, op: "rename" })} onRemove={() => onOpen({ handle, op: "remove" })}
        onConfirm={() => onWrite({ balancer, op: "remove", handle })} onCancel={() => onOpen(undefined)} />
    </>
  );
}

export type Shown = Map<string, Readonly<{ name: string | null; text: string }>>;

/**
 * No two rows show the same text. A row keeps its text while its handle and name last and no other row holds it: an
 * unnamed row, or one whose name another row holds, carries the start of its handle.
 */
export function labels(accounts: readonly ProviderAccount[], shown: Shown): readonly string[] {
  const taken = new Set<string>();
  // A row that was alone on the page can have kept the same text as one that was away then.
  const kept = accounts.map(({ handle, displayLabel }) => {
    const before = shown.get(handle);
    if (before?.name !== displayLabel || taken.has(before.text)) return undefined;
    taken.add(before.text);
    return before.text;
  });
  let shortest = 4;
  while (new Set(accounts.map(({ handle }) => handle.slice(0, shortest))).size < accounts.length) shortest += 1;
  return accounts.map(({ handle, displayLabel }, index) => {
    const before = kept[index];
    if (before !== undefined) return before;
    const marked = (length: number) => displayLabel === null
      ? `Unnamed account ${handle.slice(0, length)}` : `${displayLabel} (${handle.slice(0, length)})`;
    let text = displayLabel;
    if (text === null || taken.has(text) || accounts.filter((other) => other.displayLabel === text).length > 1) {
      let length = shortest;
      while (taken.has(marked(length)) && length < handle.length) length += 1;
      text = marked(length);
    }
    taken.add(text);
    shown.set(handle, { name: displayLabel, text });
    return text;
  });
}

/** Stale by the Usage page's rule: the reset has passed, or the measurement is too old. */
export function shown(window: ProviderAccount["fiveHour"], now: number) {
  if (window.status !== "available") return window;
  const reset = window.resetAt !== null && Date.parse(window.resetAt) <= now;
  const old = window.measuredAt !== null && Date.parse(window.measuredAt) + MAX_USAGE_MEASUREMENT_AGE_MS <= now;
  return { ...window, stale: reset || old };
}

/**
 * Reads the list again after a change. `unread` holds until a read after it lists the accounts, so that an older
 * reading never says "No accounts".
 */
export function useListAfterChange(queryKey: readonly string[], list: Readonly<{ data: ProviderAccountsResult | undefined; dataUpdatedAt: number }>) {
  const client = useQueryClient();
  const [before, setBefore] = useState<number>();
  const readAgain = useCallback(() => {
    setBefore(client.getQueryState(queryKey)?.dataUpdatedAt);
    return client.invalidateQueries({ queryKey });
  }, [client, queryKey]);
  const unread = before !== undefined && (list.data?.status !== "available" || list.dataUpdatedAt === before);
  return { unread, readAgain };
}

export function DocsLink({ path, children }: Readonly<{ path: string; children: string }>): React.JSX.Element {
  return <a className="w-fit text-step--1 underline" href={fileOnMain(path)} target="_blank" rel="noreferrer">{children}</a>;
}

/** The Usage rows, and why there is no live list when they hold no account. */
export function UsageRows({ kind, reason, snapshot, listLabel, unread }: Readonly<{
  unread: boolean;
  kind: "Claude" | "Codex"; reason: ProviderAccountsUnavailable | undefined;
  snapshot: UsageProviderState | undefined; listLabel: string;
}>): React.JSX.Element {
  const empty = snapshot?.status !== "fresh" || snapshot.accounts.length === 0;
  // A balancer taken out of the gateway keeps running, so its accounts can show while no agent starts.
  const note = reason === "not-in-gateway" ? { text: `Gateway doesn't include ${kind}: agents can't start`, link: "Add it to the gateway",
    path: "docs/wiki/install/day-two.md#include-another-agent-kind-in-the-gateway" }
    : !empty ? undefined
    : reason === "not-configured" ? { text: "Agents use their machine's own sign-in", link: "Set up shared accounts",
      path: `docs/${kind.toLowerCase()}-accounts-in-settings.md#set-up-shared-accounts` }
    : reason === "no-login" ? { text: "No codex-lb login for Cairn", link: "Set up the login", path: "docs/codex-accounts-in-settings.md#set-it-up" }
    : undefined;
  return (
    <>
      {note === undefined ? null : (
        <>
          <p role="status" className="m-0 text-step--1 text-ink-2">{note.text}</p>
          <DocsLink path={note.path}>{note.link}</DocsLink>
        </>
      )}
      {snapshot === undefined || (unread && empty && snapshot.status === "fresh") || (note !== undefined && snapshot.status === "unconfigured") ? null
        : <ProviderAccounts provider={snapshot} listLabel={listLabel} />}
    </>
  );
}

/** codex-lb's own list where this operator can read it, else the rows the Usage page shows. */
export function CodexAccounts({ snapshot, listLabel, operator }: {
  readonly snapshot: UsageProviderState | undefined;
  readonly listLabel: string;
  /** Only an Access operator may ask; any other host shows the Usage rows alone. */
  readonly operator: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState<Open>();
  const [shownLabels] = useState<Shown>(() => new Map());
  // Set at the call, so a second click before the page redraws sends nothing.
  const sending = useRef(false);
  const live = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderAccounts({ balancer: "codex", op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  const { unread, readAgain } = useListAfterChange(queryKey, live);
  const write = useMutation({
    mutationFn: (request: ProviderAccountsWrite) => requestProviderAccounts(request),
    retry: false,
    // A change made offline fails now, and is not sent when the network returns.
    networkMode: "always",
    // The list is read again whatever the change came to.
    onSettled: async () => {
      setOpen(undefined);
      await readAgain();
      sending.current = false;
    },
  });
  const send = (request: ProviderAccountsWrite) => {
    if (sending.current) return;
    sending.current = true;
    write.mutate(request);
  };
  const [adding, setAdding] = useState(false);
  const [flow, setFlow] = useState<Flow>();
  const [signedIn, setSignedIn] = useState<Readonly<{ op: Start["op"]; result?: ProviderAccountsResult }> | "closed">();
  const start = useMutation({
    mutationFn: ({ request }: Readonly<{ request: Start; name: string }>) => requestProviderAccounts(request),
    retry: false,
    networkMode: "always",
    onMutate: () => {
      write.reset();
      // A new start replaces the older code.
      setFlow(undefined);
      setSignedIn(undefined);
    },
    onSettled: (result, _error, { request, name }) => {
      if (result?.status === "code") setFlow({ ...result, op: request.op, name });
      else setSignedIn(result === undefined ? { op: request.op } : { op: request.op, result });
      setAdding(false);
      sending.current = false;
    },
  });
  const signIn = (request: Start, name: string) => {
    if (sending.current) return;
    sending.current = true;
    start.mutate({ request, name });
  };
  const op = flow?.op;
  const end = useCallback((result: ProviderAccountsResult) => {
    if (op === undefined) return;
    setFlow(undefined);
    setSignedIn({ op, result });
    void readAgain();
  }, [op, readAgain]);
  const panel = (addedName: string | undefined) => start.isPending
    ? <p role="status" className="m-0 text-step--1 text-ink-2">Starting</p>
    : flow === undefined
    ? signedIn === undefined ? null : (
      <p role="status" className="m-0 text-step--1 text-ink-2">
        {signedIn === "closed" ? "The code works until it expires" : signInNotice(signedIn.op, signedIn.result, addedName)}
      </p>
    )
    : <CodexSignIn key={flow.attemptId} flow={flow} onEnd={end} onClose={() => { setFlow(undefined); setSignedIn("closed"); }} />;
  const told = write.variables === undefined || write.isPending ? null
    : <p role="status" className="m-0 text-step--1 text-ink-2">{writeNotice(write.variables, write.data)}</p>;
  const read = live.isError ? undefined : live.data;
  const now = Date.now();
  const names = read?.status === "available" ? labels(read.accounts, shownLabels) : [];
  const added = typeof signedIn === "object" && signedIn.result?.status === "done" ? signedIn.result.handle : undefined;
  const addedName = added === undefined || read?.status !== "available" ? undefined : names[read.accounts.findIndex((account) => account.handle === added)];
  if (read?.status === "available") {
    return (
      <>
        {told}
        {panel(addedName)}
        {read.accounts.length === 0 ? unread ? null : <p role="status" className="m-0 text-ink-2">No accounts</p> : (
          <ul aria-label={listLabel} className="m-0 grid list-none gap-2 p-0">
            {read.accounts.map((account, index) => (
              <AccountRow key={account.handle} account={{
                provider: "codex", observedAt: read.observedAt, accountState: account.accountState, displayLabel: names[index] ?? null,
                fiveHour: shown(account.fiveHour, now), weekly: shown(account.weekly, now),
              }}>
                <AccountActions balancer="codex" account={account} name={names[index] ?? ""} open={open} pending={write.isPending}
                  starting={start.isPending} onOpen={setOpen} onWrite={send} onSignIn={() => signIn({ balancer: "codex", op: "sign-in", handle: account.handle }, names[index] ?? "")} />
              </AccountRow>
            ))}
          </ul>
        )}
        {adding ? (
          <div className="grid justify-items-start gap-2">
            <p className="m-0">A listed account is refreshed</p>
            <div className="flex gap-2">
              <Button type="button" variant="outline" disabled={start.isPending || write.isPending} onClick={() => signIn({ balancer: "codex", op: "add" }, "")}>Show code</Button>
              <Button type="button" variant="outline" onClick={() => setAdding(false)}>Cancel</Button>
            </div>
          </div>
        ) : <Button type="button" variant="outline" className="w-fit" disabled={start.isPending} onClick={() => setAdding(true)}>Add account</Button>}
      </>
    );
  }
  const reason = read?.status === "unavailable" ? reasonText[read.reason] : live.isError ? "request refused" : null;
  return (
    <>
      {told}
      {panel(undefined)}
      {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{listLine(read, reason)}</p>}
      <UsageRows kind="Codex" unread={unread} reason={read?.status === "unavailable" ? read.reason : undefined} snapshot={snapshot} listLabel={listLabel} />
    </>
  );
}
