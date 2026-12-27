import { useState } from "react";
import { claudeSignInCode, PAID_KEY_PREFIX, type ProviderAccountsResult, type UsageProviderState } from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { AccountRow } from "../../usage/index.tsx";
import { AccountActions, labels, reasonText, shown, UsageRows, type Open, type Shown } from "./CodexAccounts.tsx";
import { GeminiKeys as KeyAdd } from "./GeminiKeys.tsx";
import { PastedSignIn, usePastedSignIn, type Flow, type Words } from "./pastedSignIn.tsx";

const queryKey = ["settings", "provider-accounts", "claude"];

const words: Words = {
  reasons: reasonText,
  link: "Open Anthropic sign-in", field: "Code", send: "Send code", notes: [],
  done: (request, _flow, result) => request.op === "sign-in-code" && result.handle !== undefined ? "Added" : "Signed in",
};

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
  const row = usePastedSignIn({ balancer: "claude", queryKey, words, operator });
  const { live, unread, readAgain, flow, told, setTold, adding, setAdding, pending, open, setOpen, send, change } = row;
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
      {flow === undefined ? null : <PastedSignIn flow={flow} words={words} pending={pending} onClose={row.close}
        onCode={(code) => sendCode(flow, code)} />}
      {available !== undefined || reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{read?.status === "unavailable" && read.reason === "moving" ? reason : `Live list unavailable: ${reason}`}</p>}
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
