import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { claudeSignInCode, type ProviderAccount } from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { formatEasternUntil } from "../../../shared/easternTime.ts";
import { accountStateText } from "../../usage/index.tsx";
import { AccountActions, labels, reasonText, type Shown } from "./CodexAccounts.tsx";
import { GeminiKeys } from "./GeminiKeys.tsx";
import { PastedSignIn, usePastedSignIn, type Flow, type Words } from "./pastedSignIn.tsx";
import { listLine } from "./listLine.ts";

const queryKey = ["settings", "provider-accounts", "gemini"];

const words: Words = {
  reasons: { ...reasonText, "sign-in-expired": "Link expired", "paste-refused": "Paste the whole address from this link" },
  link: "Open Google sign-in", field: "Address", placeholder: "Paste the address", send: "Send address",
  notes: ["Google's last page stays empty", "Copy its address", "The link works for 5 minutes"],
  done: (_request, flow, result, listed) => flow?.handle !== undefined ? "Signed in"
    : result.handle !== undefined && listed.includes(result.handle) ? "Already signed in" : "Added",
};

function GoogleRow({ row, account, name, only }: Readonly<{
  row: ReturnType<typeof usePastedSignIn>; account: ProviderAccount; name: string; only: boolean;
}>): React.JSX.Element {
  const { open, pending } = row;
  const state = account.accountState === "refused" ? "Google blocked it" : accountStateText[account.accountState];
  const paused = account.pause === undefined ? null
    : account.pause.until === null ? "Paused by its quota" : `Paused by its quota until ${formatEasternUntil(account.pause.until)}`;
  const caution = state ?? paused;
  return (
    <li className="grid justify-items-start gap-2 rounded border border-border p-4">
      <h4 className="m-0 break-words text-step-0 font-semibold">{name}</h4>
      <p className={caution === null ? "m-0 text-step--1 text-ink-2" : "m-0 text-step--1 text-caution"}>{caution ?? "Running"}</p>
      {only && open?.handle === account.handle && open.op === "remove" ? <p className="m-0 break-words">Without a key, Gemini through the gateway stops on every machine</p> : null}
      <AccountActions balancer="gemini" account={account} name={name} open={open} pending={pending} starting={false}
        onOpen={row.setOpen} onWrite={(request) => void row.change(request)}
        onSignIn={() => void row.send({ balancer: "gemini", op: "sign-in", handle: account.handle }, `Sign in again: ${name}`, account.handle)} />
    </li>
  );
}

function GoogleList({ row, accounts, names }: Readonly<{
  row: ReturnType<typeof usePastedSignIn>; accounts: readonly ProviderAccount[]; names: readonly string[];
}>): React.JSX.Element {
  const { pending } = row;
  return (
    <>
      {accounts.length === 0 ? row.unread ? null : <p role="status" className="m-0 text-ink-2">No accounts</p> : (
        <ul aria-label="Gemini accounts" className="m-0 grid list-none gap-2 p-0">
          {accounts.map((account, index) => <GoogleRow key={account.handle} row={row} account={account} name={names[index] ?? ""} only={accounts.length === 1} />)}
        </ul>
      )}
      {row.adding ? (
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={pending} onClick={() => void row.send({ balancer: "gemini", op: "add" }, "Add account")}>Show link</Button>
          <Button type="button" variant="outline" onClick={() => row.setAdding(false)}>Cancel</Button>
        </div>
      ) : <Button type="button" variant="outline" className="w-fit" disabled={pending} onClick={() => row.setAdding(true)}>Add account</Button>}
    </>
  );
}

/** The Gemini balancer's Google accounts, and below them its keys. A key is offered only once a current list shows no account. */
export function GeminiRow({ operator }: { readonly operator: boolean }): React.JSX.Element {
  const [shownLabels] = useState<Shown>(() => new Map());
  const client = useQueryClient();
  const row = usePastedSignIn({ balancer: "gemini", queryKey, words, operator, readBeforeNext: true,
    onChanged: () => void client.resetQueries({ queryKey: ["settings", "provider-keys", "gemini"] }) });
  const { live, flow, pending } = row;
  const read = live.isError ? undefined : live.data;
  const available = read?.status === "available" ? read : undefined;
  const accounts = available?.accounts ?? [];
  const [refreshingAccounts, setRefreshingAccounts] = useState(false);
  const noAccounts = !refreshingAccounts && available !== undefined && flow === undefined && !pending && !row.unread && accounts.length === 0;
  const names = labels(accounts, shownLabels);
  // Nothing shows until the list was asked for, so a host without this gateway never flashes the section.
  const hidden = !operator || (live.data === undefined && !live.isError) || (read?.status === "unavailable" && (read.reason === "not-configured" || read.reason === "not-in-gateway"));
  const reason = read?.status === "unavailable" ? words.reasons[read.reason] : live.isError ? "request refused" : null;
  const readAfterKey = () => {
    setRefreshingAccounts(true);
    void row.readAgain().finally(() => setRefreshingAccounts(false));
  };
  const sendCode = (held: Flow, code: string) => {
    if (!claudeSignInCode.safeParse(code).success) return row.setTold(words.reasons["paste-refused"]);
    void row.send({ balancer: "gemini", op: "sign-in-code", attemptId: held.attemptId, code }, held.title, held.handle);
  };
  return (
    <>
      {hidden ? null : (
        <section aria-labelledby="gemini-accounts-heading" className="grid gap-2 border-t border-border py-3">
          <h3 id="gemini-accounts-heading" className="m-0 text-step-0 font-semibold">Gemini accounts</h3>
          {row.told === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{row.told}</p>}
          {flow === undefined ? null : <PastedSignIn flow={flow} words={words} pending={pending} onClose={row.close} onCode={(code) => sendCode(flow, code)} />}
          {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{listLine(read, reason, "Account list")}</p>}
          {available === undefined ? null : <GoogleList row={row} accounts={accounts} names={names} />}
        </section>
      )}
      <GeminiKeys operator={operator} offerKey={noAccounts} refreshingAccounts={refreshingAccounts} onSent={readAfterKey} />
    </>
  );
}
