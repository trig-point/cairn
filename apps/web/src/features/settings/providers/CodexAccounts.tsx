import { useQuery } from "@tanstack/react-query";
import { requestProviderAccounts, type ProviderAccount, type ProviderAccountsUnavailable, type UsageProviderState } from "@cairn/contract";
import { AccountRow, ProviderAccounts } from "../../usage/index.tsx";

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
};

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
  const live = useQuery({
    queryKey: ["settings", "provider-accounts", "codex"],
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
    if (read.accounts.length === 0) return <p role="status" className="m-0 text-ink-2">No accounts</p>;
    return (
      <ul aria-label={listLabel} className="m-0 grid list-none gap-2 p-0">
        {read.accounts.map(({ handle, fiveHour, weekly, accountState }, index) => (
          <AccountRow key={handle} account={{
            provider: "codex", observedAt: read.observedAt, accountState, displayLabel: names[index] ?? null,
            fiveHour: shown(fiveHour, now), weekly: shown(weekly, now),
          }} />
        ))}
      </ul>
    );
  }
  const reason = read === undefined ? (live.isError ? "request refused" : null) : reasonText[read.reason];
  return (
    <>
      {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">Live list unavailable: {reason}</p>}
      {snapshot === undefined ? null : <ProviderAccounts provider={snapshot} listLabel={listLabel} />}
    </>
  );
}
