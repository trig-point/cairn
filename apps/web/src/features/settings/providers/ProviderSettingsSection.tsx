import { accountRoom, type UsageProviderState } from "@cairn/contract";
import { useOptionalAuth } from "../../../app/auth.ts";
import { NeedsWebAddress } from "../../../shared/components/NeedsWebAddress.tsx";
import type { UsageReader } from "../../transport/index.ts";
import { BalancerLink, usageStatusText, useUsageReading } from "../../usage/index.tsx";
import { ClaudeAccounts } from "./ClaudeAccounts.tsx";
import { CodexAccounts } from "./CodexAccounts.tsx";
import { GatewayEndpoints } from "./GatewayEndpoints.tsx";
import { GeminiKeys } from "./GeminiKeys.tsx";
import { GeminiRow } from "./GoogleAccounts.tsx";

type ProviderSettingsProps = {
  readonly operator?: boolean;
  readonly signInNeeded?: string | undefined;
  readonly usage: UsageReader | undefined;
  readonly fleetLive: boolean;
};

export function ProviderSettingsSection(props: ProviderSettingsProps): React.JSX.Element {
  const auth = useOptionalAuth();
  return (
    <section className="grid gap-3 border border-border-strong p-5 sm:p-7" aria-labelledby="providers-heading">
      <h2 id="providers-heading" className="m-0 text-step-1 font-semibold">Providers</h2>
      {auth?.hostMode === "local" ? <NeedsWebAddress feature="Shared gateways" /> : <GatewaySettings {...props} />}
    </section>
  );
}

/** Room for the price-weighted usage sentence. It stays empty until CAI-8401 lands, so no percentage is shown here yet. */
export function ProviderSummaryLine({ provider }: { readonly provider: "claude" | "codex" | "gemini" }): React.JSX.Element {
  return <p data-provider-summary={provider} className="m-0 text-step--1 text-ink-2" />;
}

/** One line from the usage Cairn already has: how many sharing accounts can still take requests. No combined percentage until account plans are known. */
function poolLine(provider: UsageProviderState | undefined): string | null {
  if (provider === undefined) return null;
  if (provider.status === "unconfigured") return "No shared accounts in use";
  if (provider.status === "unavailable") return provider.reason === "stale" ? "Accounts out of date"
    : provider.reason === "waiting-for-observation" ? "Reading accounts" : "Accounts unavailable";
  const sharing = provider.accounts.filter(({ accountState }) => accountState === "active" || accountState === "unknown");
  if (sharing.length === 0) return "No account is sharing the work";
  const room = (account: (typeof sharing)[number]): number | null =>
    account.accountState === "active" && account.weekly.status === "available" && !account.weekly.stale
      && Math.round(account.weekly.percentUsed) >= 100 ? 0 : accountRoom(account);
  const free = sharing.filter((account) => room(account) !== null && room(account)! > 0).length;
  const unknown = sharing.filter((account) => room(account) === null).length;
  return `${free} of ${sharing.length} accounts can take requests${unknown > 0 ? `, ${unknown} not known` : ""}`;
}

function GatewaySettings({ operator = false, signInNeeded, usage, fleetLive }: ProviderSettingsProps): React.JSX.Element {
  const reading = useUsageReading(usage);
  const accounts = reading.kind === "ready" ? reading.providers : undefined;
  const balancers = reading.kind === "ready" ? reading.balancers : undefined;
  const claudePool = poolLine(accounts?.claude);
  const codexPool = poolLine(accounts?.codex);
  return (
    <>
      {signInNeeded === undefined ? null : <p className="m-0 text-ink-2">{signInNeeded}</p>}
      <p className="m-0"><a className="underline" href="/usage">Usage</a></p>
      <ul className="m-0 grid list-none p-0">
        <li className="grid gap-2 border-t border-border py-3">
          <span>Claude</span>
          {claudePool === null ? null : <p role="status" data-pool-line="claude" className="m-0 text-step--1 text-ink-2">{claudePool}</p>}
          <ProviderSummaryLine provider="claude" />
          <ClaudeAccounts operator={operator} snapshot={accounts?.claude} listLabel="Claude accounts" />
          <BalancerLink balancer="claude" balancers={balancers} />
        </li>
        <li className="grid gap-2 border-t border-border py-3">
          <span>Codex</span>
          {codexPool === null ? null : <p role="status" data-pool-line="codex" className="m-0 text-step--1 text-ink-2">{codexPool}</p>}
          <ProviderSummaryLine provider="codex" />
          <CodexAccounts operator={operator} snapshot={accounts?.codex} listLabel="Codex accounts" />
          <BalancerLink balancer="codex" balancers={balancers} />
          <GeminiKeys operator={operator} balancer="codex" />
        </li>
      </ul>
      <GeminiRow operator={operator} />
      <BalancerLink balancer="gemini" balancers={balancers} />
      <ProviderSummaryLine provider="gemini" />
      <GatewayEndpoints operator={operator} />
      {reading.kind === "ready" ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{usageStatusText(reading, fleetLive)}</p>}
    </>
  );
}
