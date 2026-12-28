import { useEffect, useSyncExternalStore } from "react";
import type { GeminiAccountUsage, GeminiKeyUsage, GeminiUsage, MuseUsage, PlaneUsageWindow, ProviderAccountState, UsageProviderState } from "@cairn/contract";

import { listenForPageWake, type UsageReader, type UsageReading } from "../transport/index.ts";

const refreshIntervalMs = 30_000;
const usageTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const unavailable: UsageReading = { kind: "unavailable" };
const readUnavailable = (): UsageReading => unavailable;
const subscribeUnavailable = () => () => undefined;

type PlaneUsageAccount = Extract<UsageProviderState, { status: "fresh" }>["accounts"][number];
export const accountStateText: Record<ProviderAccountState, string | null> = {
  active: null,
  "sign-in-required": "Needs sign-in",
  refused: "Access refused",
  off: "Turned off",
  unknown: "State unknown",
};

function Time({ value }: { value: string }): React.JSX.Element {
  return <time dateTime={value}>{usageTime.format(new Date(value))}</time>;
}

function Window({ value }: { value: PlaneUsageWindow }): React.JSX.Element {
  if (value.status === "unavailable") return <>Unavailable</>;
  return (
    <>
      <span>{percent.format(value.percentUsed)}% used</span>
      {value.stale && <span className="ml-2 text-caution">Stale</span>}
      <div className="text-ink-2">
        {value.resetAt === null ? "Not started" : <>Resets <Time value={value.resetAt} /></>}
      </div>
      {value.measuredAt === null && <div className="text-ink-2">Reading age unknown</div>}
    </>
  );
}

export function AccountRow({ account, children }: { account: PlaneUsageAccount; children?: React.ReactNode }): React.JSX.Element {
  return (
    <li className="grid min-w-0 gap-3 rounded border border-border p-4 sm:grid-cols-[minmax(0,1fr)_2fr]">
      <div className="min-w-0">
        <h3 className="m-0 break-words text-step-0 font-semibold">
          {account.displayLabel ?? "Label unavailable"}
        </h3>
        {accountStateText[account.accountState] !== null
          && <p className="m-0 text-step--1 text-caution">{accountStateText[account.accountState]}</p>}
      </div>
      <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3 text-step--1">
        <div><dt className="font-semibold">5-hour</dt><dd className="m-0"><Window value={account.fiveHour} /></dd></div>
        <div><dt className="font-semibold">Weekly</dt><dd className="m-0"><Window value={account.weekly} /></dd></div>
        <div><dt className="font-semibold">Last read</dt><dd className="m-0"><Time value={account.observedAt} /></dd></div>
      </dl>
      {children === undefined ? null : <div className="grid gap-2 sm:col-span-2">{children}</div>}
    </li>
  );
}

export function ProviderAccounts({ provider, listLabel }: {
  provider: UsageProviderState;
  listLabel?: string;
}): React.JSX.Element {
  return (
    <>
      {provider.status === "unconfigured" && <p role="status" className="m-0 text-ink-2">Usage not configured</p>}
      {provider.status === "unavailable" && (
        <div role="status" className="text-ink-2">
          {provider.reason === "stale" ? "Usage stale"
            : provider.reason === "waiting-for-observation" ? "Waiting for usage" : "Usage unavailable"}
          {provider.lastObservedAt !== null && <div>Last read <Time value={provider.lastObservedAt} /></div>}
        </div>
      )}
      {provider.status === "fresh" && (provider.accounts.length === 0
        ? <div role="status" className="text-ink-2">No accounts<div>Last read <Time value={provider.observedAt} /></div></div>
        : (
          <ul aria-label={listLabel} className="m-0 grid list-none gap-2 p-0">
            {provider.accounts.map((account, index) => (
              <AccountRow key={index} account={account} />
            ))}
          </ul>
        ))}
    </>
  );
}

const geminiStateText: Record<GeminiAccountUsage["state"], string | null> = {
  active: null, paused: "Paused by its quota", "sign-in-required": "Needs a new sign-in",
  refused: "Blocked by Google", off: "Turned off", unknown: "State unknown",
};

const geminiReasonText: Partial<Record<Extract<GeminiUsage, { status: "unavailable" }>["reason"], string>> = {
  reading: "Reading", unreachable: "Gateway unreachable", unsupported: "Gateway needs an update",
  "authentication-failed": "Balancer refused the read", "container-stopped": "Balancer is stopped",
};

const reasonText = (reason: Extract<GeminiUsage, { status: "unavailable" }>["reason"]) => geminiReasonText[reason] ?? "Read failed";

function GeminiRow({ name, state, counts }: {
  name: string; state: React.ReactNode; counts: GeminiAccountUsage["counts"];
}): React.JSX.Element {
  return (
    <li className="grid min-w-0 gap-3 rounded border border-border p-4 sm:grid-cols-[minmax(0,1fr)_2fr]">
      <div className="min-w-0">
        <h3 className="m-0 break-all text-step-0 font-semibold">{name}</h3>
        {state !== null && <p className="m-0 text-step--1 text-caution">{state}</p>}
      </div>
      {counts === null ? <p className="m-0 text-step--1">Requests unknown</p> : (
        <dl className="m-0 grid grid-cols-2 gap-3 text-step--1">
          <div><dt className="font-semibold">Requests</dt><dd className="m-0">{counts.success} worked, {counts.failed} failed</dd></div>
          <div><dt className="font-semibold">Recent</dt><dd className="m-0">{counts.recent.success} worked, {counts.recent.failed} failed</dd></div>
        </dl>
      )}
    </li>
  );
}

const keyStateText = (state: GeminiKeyUsage["state"]) => state === "active" ? null
  : state === null ? "State not reported" : `State: ${state}`;

function GeminiRead({ name, list }: {
  name: string; list: Extract<GeminiUsage, { status: "available" }>["accounts" | "keys"];
}): React.JSX.Element {
  if (list.status === "not-read") {
    return <p role="status" className="m-0 text-ink-2">{name} not read: {reasonText(list.reason)}</p>;
  }
  return (
    <p className="m-0 text-step--1 text-ink-2">
      {name} last read <Time value={list.readAt} />{list.stale && <span className="ml-2 text-caution">Stale</span>}
    </p>
  );
}

export function GeminiAccounts({ gemini }: { gemini: GeminiUsage | undefined }): React.JSX.Element {
  if (gemini === undefined || gemini.status === "not-installed") return <p role="status" className="m-0 text-ink-2">Not installed</p>;
  if (gemini.status === "unavailable") {
    return <p role="status" className="m-0 text-ink-2">{gemini.reason === "reading" ? "Reading" : `Not read: ${reasonText(gemini.reason)}`}</p>;
  }
  const { accounts, keys } = gemini;
  const empty = accounts.status === "read" && keys.status === "read" && accounts.rows.length === 0 && keys.rows.length === 0;
  return (
    <>
      <p className="m-0 text-step--1 text-ink-2">Since the balancer last started</p>
      <GeminiRead name="Accounts" list={accounts} />
      <GeminiRead name="Keys" list={keys} />
      {empty ? <p role="status" className="m-0 text-ink-2">No accounts and no keys</p> : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {accounts.status === "read" && accounts.rows.map((account, index) => (
            <GeminiRow key={index} name={accounts.rows.length > 1 ? `Google account ${index + 1}` : "Google account"}
              counts={account.counts} state={account.pausedUntil === null ? geminiStateText[account.state]
                : <>{geminiStateText[account.state]} until <Time value={account.pausedUntil} /></>} />
          ))}
          {keys.status === "read" && keys.rows.map((row) => (
            <GeminiRow key={row.fingerprint} name={`Key ${row.fingerprint}`} counts={row.counts} state={keyStateText(row.state)} />
          ))}
        </ul>
      )}
    </>
  );
}

const museReasonText: Record<Extract<MuseUsage, { status: "unavailable" }>["reason"], string> = {
  reading: "Reading", "no-machine": "Not read: no machine", "not-installed": "Not installed",
  "signed-out": "Not read: signed out", failed: "Read failed",
};

export function MuseAccount({ muse }: { muse: MuseUsage | undefined }): React.JSX.Element {
  if (muse === undefined || muse.status === "unavailable") {
    return <p role="status" className="m-0 text-ink-2">{museReasonText[muse?.reason ?? "no-machine"]}</p>;
  }
  return (
    <div className="grid min-w-0 gap-3 rounded border border-border p-4 sm:grid-cols-[minmax(0,1fr)_2fr]">
      <div className="min-w-0">
        <h3 className="m-0 break-words text-step-0 font-semibold">{muse.tier}</h3>
        <p className="m-0 break-words text-step--1 text-ink-2">Read by {muse.machine}</p>
      </div>
      <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3 text-step--1">
        <div><dt className="font-semibold">5-hour</dt><dd className="m-0"><Window value={muse.fiveHour} /></dd></div>
        <div><dt className="font-semibold">Weekly</dt><dd className="m-0"><Window value={muse.weekly} /></dd></div>
        <div><dt className="font-semibold">Last read</dt><dd className="m-0"><Time value={muse.measuredAt} />{muse.stale && <span className="ml-2 text-caution">Stale</span>}</dd></div>
      </dl>
    </div>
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
