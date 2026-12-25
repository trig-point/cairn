import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { claudeSignInCode, PAID_KEY_PREFIX, requestProviderAccounts, type ClaudeAccountsSignIn, type ProviderAccountsResult, type ProviderAccountsWrite, type UsageProviderState } from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { Input } from "../../../shared/ui/input.tsx";
import { AccountRow } from "../../usage/index.tsx";
import { AccountActions, labels, reasonText, shown, useListAfterChange, UsageRows, writeNotice, type Open, type Shown } from "./CodexAccounts.tsx";
import { GeminiKeys as KeyAdd } from "./GeminiKeys.tsx";

const queryKey = ["settings", "provider-accounts", "claude"];

type Flow = Readonly<{ attemptId: string; url: string; title: string; handle?: string }>;

/** Outcome of a sign-in step. A lost reply reads as not confirmed. */
function notice(request: ClaudeAccountsSignIn, result: ProviderAccountsResult | undefined): string | null {
  if (result?.status === "link") return result.wrongAccount ? "Wrong account" : null;
  if (result?.status === "done") return request.op === "sign-in-code" && result.handle !== undefined ? "Added" : "Signed in";
  return result?.status === "unavailable" ? reasonText[result.reason] ?? "Not set up" : "Not confirmed, check the list";
}

/** Whether a step's answer means the connector no longer holds the sign-in. */
function ended(request: ClaudeAccountsSignIn, result: ProviderAccountsResult | undefined): boolean {
  if (result?.status === "done" || result?.status === "unconfirmed") return true;
  if (result?.status !== "unavailable") return false;
  return result.reason === "sign-in-expired" || result.reason === "sign-in-failed"
    || (result.reason === "unknown-account" && request.op === "sign-in-code");
}

/** The link and the pasted code. The code lives only in its field until it is sent. */
function ClaudeSignIn({ flow, pending, onCode, onClose }: Readonly<{
  flow: Flow; pending: boolean; onCode: (code: string) => void; onClose: () => void;
}>): React.JSX.Element {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get("code");
    const code = typeof value === "string" ? value.trim() : "";
    event.currentTarget.reset();
    if (code !== "") onCode(code);
  };
  return (
    <section aria-label="Sign in" className="grid justify-items-start gap-2">
      <p className="m-0 break-words">{flow.title}</p>
      <a className="break-all underline" href={flow.url} target="_blank" rel="noreferrer noopener">Open Anthropic sign-in</a>
      <form className="flex flex-wrap gap-2" onSubmit={submit}>
        <Input key={flow.url} type="password" name="code" aria-label="Code" autoComplete="off" maxLength={2048} required />
        <Button type="submit" variant="outline" disabled={pending}>Send code</Button>
        <Button type="button" variant="outline" onClick={onClose}>Close</Button>
      </form>
    </section>
  );
}

type ListedAccount = Extract<ProviderAccountsResult, { status: "available" }>["accounts"][number];

/** An API key billed per use, under the name the operator gave it. It has no usage windows and can only be removed. */
function PaidKeyRow({ account, open, pending, onOpen, onRemove }: Readonly<{
  account: ListedAccount; open: Open | undefined; pending: boolean; onOpen: (open: Open | undefined) => void; onRemove: () => void;
}>): React.JSX.Element {
  const name = account.displayLabel?.slice(PAID_KEY_PREFIX.length) ?? "Unnamed";
  const confirming = open?.handle === account.handle && open.op === "remove";
  return (
    <li className="grid justify-items-start gap-2 rounded border border-border p-4">
      <h3 className="m-0 break-words text-step-0 font-semibold">{name}</h3>
      <p className="m-0 text-step--1 text-ink-2">Paid key</p>
      {account.paidKey?.switchedOn === true ? <p className="m-0 text-step--1 text-caution">May be used automatically</p> : null}
      {confirming ? <p className="m-0 break-words">Remove {name}?</p> : null}
      <div className="flex gap-2">
        {confirming ? (
          <>
            <Button type="button" variant="outline" disabled={pending} onClick={onRemove}>Confirm remove</Button>
            <Button type="button" variant="outline" onClick={() => onOpen(undefined)}>Cancel</Button>
          </>
        ) : <Button type="button" variant="outline" disabled={pending} onClick={() => onOpen({ handle: account.handle, op: "remove" })}>Remove</Button>}
      </div>
    </li>
  );
}

/** TeamClaude's own list where this operator can read it; otherwise the rows the Usage page shows. */
export function ClaudeAccounts({ snapshot, listLabel, operator }: {
  readonly snapshot: UsageProviderState | undefined;
  readonly listLabel: string;
  /** Only an Access operator may ask; any other host shows the Usage rows alone. */
  readonly operator: boolean;
}): React.JSX.Element {
  const [shownLabels] = useState<Shown>(() => new Map());
  const [flow, setFlow] = useState<Flow>();
  const [told, setTold] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState(false);
  // Set at the call, so a second click before the page redraws sends nothing.
  const sending = useRef(false);
  const live = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderAccounts({ balancer: "claude", op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  const { unread, readAgain } = useListAfterChange(queryKey, live);
  // Sent without React Query, which would keep a pasted code among its variables.
  const send = async (request: ClaudeAccountsSignIn, title: string, handle?: string) => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setTold(null);
    let result: ProviderAccountsResult | undefined;
    try {
      result = await requestProviderAccounts(request);
    } catch (error) {
      // A lost or unreadable reply leaves the result unset, which reads "Not confirmed".
      if (!(error instanceof Error)) throw error;
    }
    if (result?.status === "link") setFlow({ attemptId: result.attemptId, url: result.url, title, ...(handle === undefined ? {} : { handle }) });
    else if (ended(request, result)) setFlow(undefined);
    // Before the outcome shows, so it never stands beside the older list.
    if (request.op === "sign-in-code") void readAgain();
    setTold(notice(request, result));
    setAdding(false);
    setPending(false);
    sending.current = false;
  };
  const [open, setOpen] = useState<Open>();
  const change = async (request: ProviderAccountsWrite) => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setTold(null);
    let result: ProviderAccountsResult | undefined;
    try {
      result = await requestProviderAccounts(request);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
    // The connector may have ended this account's sign-in, whatever it answered.
    setFlow((held) => held?.handle === request.handle ? undefined : held);
    setTold(writeNotice(request, result));
    // The list is read again whatever the change came to.
    await readAgain();
    setOpen(undefined);
    setPending(false);
    sending.current = false;
  };
  const read = live.isError ? undefined : live.data;
  const available = read?.status === "available" ? read : undefined;
  const now = Date.now();
  const accounts = available?.accounts.filter((account) => account.paidKey === undefined) ?? [];
  const paidKeys = available?.accounts.filter((account) => account.paidKey !== undefined) ?? [];
  const names = labels(accounts, shownLabels);
  const reason = read?.status === "unavailable" ? reasonText[read.reason] : live.isError ? "request refused" : null;
  const sendCode = (held: Flow, code: string) => {
    if (!claudeSignInCode.safeParse(code).success) return setTold(reasonText["paste-refused"] ?? null);
    void send({ balancer: "claude", op: "sign-in-code", attemptId: held.attemptId, code }, held.title, held.handle);
  };
  // The form keeps one place among its siblings, so a failed list read leaves a pasted code in it.
  return (
    <>
      {told === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{told}</p>}
      {flow === undefined ? null : <ClaudeSignIn flow={flow} pending={pending} onClose={() => { setFlow(undefined); setTold(null); }}
        onCode={(code) => sendCode(flow, code)} />}
      {available !== undefined || reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">Live list unavailable: {reason}</p>}
      {available !== undefined ? (
        <>
        {accounts.length === 0 ? unread ? null : <p role="status" className="m-0 text-ink-2">No accounts</p> : (
          <ul aria-label={listLabel} className="m-0 grid list-none gap-2 p-0">
            {accounts.map((account, index) => (
              <AccountRow key={account.handle} account={{
                provider: "claude", observedAt: available.observedAt, accountState: account.accountState, displayLabel: names[index] ?? null,
                fiveHour: shown(account.fiveHour, now), weekly: shown(account.weekly, now),
              }}>
                <AccountActions balancer="claude" account={account} name={names[index] ?? ""} open={open} pending={pending} starting={false}
                  onOpen={setOpen} onWrite={(request) => void change(request)}
                  onSignIn={() => void send({ balancer: "claude", op: "sign-in", handle: account.handle }, `Sign in again: ${names[index] ?? ""}`, account.handle)} />
              </AccountRow>
            ))}
          </ul>
        )}
        {adding ? (
          <div className="grid justify-items-start gap-2">
            <p className="m-0">A listed account is refreshed</p>
            <div className="flex gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={() => void send({ balancer: "claude", op: "add" }, "Add account")}>Show link</Button>
              <Button type="button" variant="outline" onClick={() => setAdding(false)}>Cancel</Button>
            </div>
          </div>
        ) : <Button type="button" variant="outline" className="w-fit" disabled={pending} onClick={() => setAdding(true)}>Add account</Button>}
        {paidKeys.length === 0 ? null : (
          <ul aria-label="Paid keys" className="m-0 grid list-none gap-2 p-0">
            {paidKeys.map((account) => <PaidKeyRow key={account.handle} account={account} open={open} pending={pending} onOpen={setOpen}
              onRemove={() => void change({ balancer: "claude", op: "remove", handle: account.handle })} />)}
          </ul>
        )}
        </>
      ) : <UsageRows kind="Claude" unread={unread} reason={read?.status === "unavailable" ? read.reason : undefined} snapshot={snapshot} listLabel={listLabel} />}
      <KeyAdd balancer="claude" operator={operator} onSent={() => void readAgain()} />
    </>
  );
}
