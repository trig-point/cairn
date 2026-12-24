import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import {
  requestProviderAccounts, type ProviderAccount, type ProviderAccountsResult, type ProviderAccountsUnavailable,
  type ProviderAccountsWrite, type UsageProviderState,
} from "@cairn/contract";
import { Input } from "../../../shared/ui/input.tsx";
import { AccountRow, ProviderAccounts } from "../../usage/index.tsx";
import { EditorButtons, RowActions } from "../github-access/credentialSection.tsx";

const reasonText: Record<ProviderAccountsUnavailable, string | null> = {
  // A gateway without an admin login is the normal view-only setup.
  "not-configured": null,
  "wrong-machine": "usage is read from another machine",
  "port-mismatch": "usage port differs from codex-lb",
  "login-file-unusable": "login file unusable",
  "authentication-failed": "login refused",
  "read-failed": "read failed",
  "too-large": "too many accounts",
  "invalid-inventory": "unexpected reply",
  unreachable: "gateway machine unreachable",
  unsupported: "gateway machine needs an update",
  "not-codex-lb": "codex-lb not on its port",
  "name-hidden": "Name not allowed",
  "unknown-account": "Account not found",
  busy: "Busy",
  "write-refused": "Refused",
};

const queryKey = ["settings", "provider-accounts", "codex"];

/** What a change came to, in a few words. A lost reply reads as not confirmed. */
function notice(request: ProviderAccountsWrite, result: ProviderAccountsResult | undefined): string {
  if (result?.status === "done") return request.op === "remove" ? "Removed" : "Renamed";
  return result?.status === "unavailable" ? reasonText[result.reason] ?? "Not set up" : "Not confirmed";
}

type Open = Readonly<{ handle: string; op: ProviderAccountsWrite["op"] }>;

function AccountActions({ account, name, open, pending, onOpen, onWrite }: Readonly<{
  account: ProviderAccount; name: string; open: Open | undefined; pending: boolean;
  onOpen: (open: Open | undefined) => void; onWrite: (request: ProviderAccountsWrite) => void;
}>): React.JSX.Element {
  const { handle } = account;
  if (open?.handle === handle && open.op === "rename") {
    const rename = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const value = new FormData(event.currentTarget).get("label");
      const label = typeof value === "string" ? value.trim() : "";
      if (label !== "") onWrite({ balancer: "codex", op: "rename", handle, label });
    };
    return (
      <form className="grid gap-2" onSubmit={rename}>
        <Input name="label" aria-label={`New name for ${name}`} defaultValue={account.displayLabel ?? ""} maxLength={80} required />
        <EditorButtons pending={pending} onCancel={() => onOpen(undefined)} />
      </form>
    );
  }
  const confirming = open?.handle === handle && open.op === "remove";
  return (
    <>
      {confirming ? <p className="m-0 break-words">Remove {name}?</p> : null}
      <RowActions confirming={confirming} pending={pending} replaceLabel="Rename"
        onReplace={() => onOpen({ handle, op: "rename" })} onRemove={() => onOpen({ handle, op: "remove" })}
        onConfirm={() => onWrite({ balancer: "codex", op: "remove", handle })} onCancel={() => onOpen(undefined)} />
    </>
  );
}

/** Rows that share a label, or have none, get a number, so each one can be told apart. */
function labels(accounts: readonly ProviderAccount[]): readonly string[] {
  return accounts.map((account, index) => {
    const same = accounts.filter((other) => other.displayLabel === account.displayLabel).length;
    const number = accounts.slice(0, index + 1).filter((other) => other.displayLabel === account.displayLabel).length;
    if (account.displayLabel === null) return `Unnamed account ${number}`;
    return same === 1 ? account.displayLabel : `${account.displayLabel} (${number})`;
  });
}

/** A window whose reset has passed no longer describes the account, as on the Usage page. */
function shown(window: ProviderAccount["fiveHour"], now: number) {
  return window.status === "available" ? { ...window, stale: window.resetAt !== null && Date.parse(window.resetAt) <= now } : window;
}

/** codex-lb's own list where this operator can read it, else the rows the Usage page shows. */
export function CodexAccounts({ snapshot, listLabel, operator }: {
  readonly snapshot: UsageProviderState | undefined;
  readonly listLabel: string;
  /** Only an Access operator may ask; any other host shows the Usage rows alone. */
  readonly operator: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState<Open>();
  const client = useQueryClient();
  const write = useMutation({
    mutationFn: (request: ProviderAccountsWrite) => requestProviderAccounts(request),
    retry: false,
    // The list is read again whatever the change came to.
    onSettled: async () => {
      setOpen(undefined);
      await client.invalidateQueries({ queryKey });
    },
  });
  const told = write.variables === undefined || write.isPending ? null
    : <p role="status" className="m-0 text-step--1 text-ink-2">{notice(write.variables, write.data)}</p>;
  const live = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderAccounts({ balancer: "codex", op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  const read = live.isError ? undefined : live.data;
  const now = Date.now();
  if (read?.status === "available") {
    const names = labels(read.accounts);
    return (
      <>
        {told}
        {read.accounts.length === 0 ? <p role="status" className="m-0 text-ink-2">No accounts</p> : (
          <ul aria-label={listLabel} className="m-0 grid list-none gap-2 p-0">
            {read.accounts.map((account, index) => (
              <AccountRow key={account.handle} account={{
                provider: "codex", observedAt: read.observedAt, accountState: account.accountState, displayLabel: names[index] ?? null,
                fiveHour: shown(account.fiveHour, now), weekly: shown(account.weekly, now),
              }}>
                <AccountActions account={account} name={names[index] ?? ""} open={open} pending={write.isPending}
                  onOpen={setOpen} onWrite={write.mutate} />
              </AccountRow>
            ))}
          </ul>
        )}
      </>
    );
  }
  const reason = read?.status === "unavailable" ? reasonText[read.reason] : live.isError ? "request refused" : null;
  return (
    <>
      {told}
      {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">Live list unavailable: {reason}</p>}
      {snapshot === undefined ? null : <ProviderAccounts provider={snapshot} listLabel={listLabel} />}
    </>
  );
}
