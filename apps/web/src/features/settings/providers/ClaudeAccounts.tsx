import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { requestProviderAccounts, type UsageProviderState } from "@cairn/contract";
import { AccountRow, ProviderAccounts } from "../../usage/index.tsx";
import { labels, reasonText, shown, type Shown } from "./CodexAccounts.tsx";

/** TeamClaude's own list where this operator can read it, else the rows the Usage page shows. View only. */
export function ClaudeAccounts({ snapshot, listLabel, operator }: {
  readonly snapshot: UsageProviderState | undefined;
  readonly listLabel: string;
  /** Only an Access operator may ask; any other host shows the Usage rows alone. */
  readonly operator: boolean;
}): React.JSX.Element {
  const [shownLabels] = useState<Shown>(() => new Map());
  const live = useQuery({
    queryKey: ["settings", "provider-accounts", "claude"],
    queryFn: ({ signal }) => requestProviderAccounts({ balancer: "claude", op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  const read = live.isError ? undefined : live.data;
  if (read?.status === "available") {
    const now = Date.now();
    const names = labels(read.accounts, shownLabels);
    return read.accounts.length === 0 ? <p role="status" className="m-0 text-ink-2">No accounts</p> : (
      <ul aria-label={listLabel} className="m-0 grid list-none gap-2 p-0">
        {read.accounts.map((account, index) => (
          <AccountRow key={account.handle} account={{
            provider: "claude", observedAt: read.observedAt, accountState: account.accountState, displayLabel: names[index] ?? null,
            fiveHour: shown(account.fiveHour, now), weekly: shown(account.weekly, now),
          }} />
        ))}
      </ul>
    );
  }
  // For Claude a missing login is not a normal setup, so it is said too.
  const reason = read?.status === "unavailable" ? reasonText[read.reason] ?? "not configured" : live.isError ? "request refused" : null;
  return (
    <>
      {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">Live list unavailable: {reason}</p>}
      {snapshot === undefined ? null : <ProviderAccounts provider={snapshot} listLabel={listLabel} />}
    </>
  );
}
