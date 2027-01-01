import { useEffect, useSyncExternalStore } from "react";
import { BALANCER_PAGES, RESET_NEWS_SOURCES, resetNewsText, type BalancerMachines, type ModelBalancerId, type ProviderAccountState, type ResetNewsStatus, type UsageProviderState } from "@cairn/contract";

import { listenForPageWake, type UsageReader, type UsageReading } from "../transport/index.ts";

const refreshIntervalMs = 30_000;
const unavailable: UsageReading = { kind: "unavailable" };
const readUnavailable = (): UsageReading => unavailable;
const subscribeUnavailable = () => () => undefined;

export const accountStateText: Record<ProviderAccountState, string | null> = {
  active: null,
  "sign-in-required": "Needs sign-in",
  refused: "Access refused",
  off: "Turned off",
  unknown: "State unknown",
};

export function AccountRow({ account, children }: {
  account: Readonly<{ displayLabel: string | null; accountState: ProviderAccountState }>;
  children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <li className="grid min-w-0 gap-3 rounded border border-border p-4">
      <div className="min-w-0">
        <h3 className="m-0 break-words text-step-0 font-semibold">
          {account.displayLabel ?? "Label unavailable"}
        </h3>
        {accountStateText[account.accountState] !== null
          && <p className="m-0 text-step--1 text-caution">{accountStateText[account.accountState]}</p>}
      </div>
      {children === undefined ? null : <div className="grid gap-2">{children}</div>}
    </li>
  );
}

/** The snapshot's accounts, by name and state, for when a balancer's own list can't be read. */
export function ProviderAccounts({ provider, listLabel }: {
  provider: UsageProviderState;
  listLabel?: string;
}): React.JSX.Element {
  if (provider.status !== "fresh") {
    return (
      <p role="status" className="m-0 text-ink-2">
        {provider.status === "unconfigured" ? "Account list not set up"
          : provider.reason === "stale" ? "Accounts out of date"
            : provider.reason === "waiting-for-observation" ? "Reading accounts" : "Accounts unavailable"}
      </p>
    );
  }
  if (provider.accounts.length === 0) return <p role="status" className="m-0 text-ink-2">No accounts</p>;
  return (
    <ul aria-label={listLabel} className="m-0 grid list-none gap-2 p-0">
      {provider.accounts.map((account, index) => (
        <AccountRow key={index} account={account} />
      ))}
    </ul>
  );
}

/** A link to a balancer's own page, or nothing when the balancer isn't known to be installed. */
export function BalancerLink({ balancer, balancers }: {
  balancer: ModelBalancerId; balancers: BalancerMachines | undefined;
}): React.JSX.Element | null {
  const installed = balancers?.[balancer];
  if (installed === undefined) return null;
  const { product, url } = BALANCER_PAGES[balancer];
  return (
    <div className="grid min-w-0 justify-items-start gap-1">
      <a className="underline" href={url} target="_blank" rel="noreferrer">Open {product}</a>
      <p className="m-0 break-words text-step--1 text-ink-2">Opens on {installed.machine ?? "the gateway machine"}</p>
      {balancer === "gemini" ? (
        <p className="m-0 break-words text-step--1 text-ink-2">For the key, first run there: <code>cairn model-gateway open gemini</code></p>
      ) : null}
    </div>
  );
}

/** Announced or unread reset news, or nothing when reset news is absent or has nothing to say. */
export function ResetNewsNotice({ news }: { news: ResetNewsStatus | undefined }): React.JSX.Element | null {
  if (news === undefined) return null;
  if (news.announced.length === 0 && news.si === "read" && news.when === "read" && (news.posts === undefined || news.posts === "read")) return null;
  return (
    <section aria-label="Reset news" className="grid min-w-0 gap-2 rounded border border-border p-4">
      <p className="m-0 text-step-0 font-semibold">{resetNewsText(news)}</p>
      <p className="m-0 flex flex-wrap gap-x-4 gap-y-1">
        {Object.entries(RESET_NEWS_SOURCES).filter(([id]) => id !== "posts" || news.posts !== undefined).map(([, source]) => (
          <a key={source.url} className="underline" href={source.url} target="_blank" rel="noreferrer">{source.name}</a>
        ))}
      </p>
    </section>
  );
}

// One caller is mounted at a time: the reader does not count its users, so a second release would stop the first.
export function useUsageReading(usage: UsageReader | undefined): UsageReading {
  const read = usage?.read ?? readUnavailable;
  const reading = useSyncExternalStore(usage?.subscribe ?? subscribeUnavailable, read, read);

  useEffect(() => {
    if (usage === undefined) return;
    const deactivate = usage.activate();
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") usage.refresh();
    };
    const timer = window.setInterval(refreshIfVisible, refreshIntervalMs);
    const stopWake = listenForPageWake(refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      stopWake();
      deactivate();
    };
  }, [usage]);

  return reading;
}

export function usageStatusText(reading: Exclude<UsageReading, { kind: "ready" }>, fleetLive: boolean): string {
  return reading.kind === "unavailable" ? "Usage unavailable"
    : reading.kind === "denied" ? "Usage access denied"
      : reading.kind === "disconnected" && !fleetLive ? "Disconnected"
        : "Loading usage";
}
