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

function GatewaySettings({ operator = false, signInNeeded, usage, fleetLive }: ProviderSettingsProps): React.JSX.Element {
  const reading = useUsageReading(usage);
  const accounts = reading.kind === "ready" ? reading.providers : undefined;
  const balancers = reading.kind === "ready" ? reading.balancers : undefined;
  return (
    <>
      {signInNeeded === undefined ? null : <p className="m-0 text-ink-2">{signInNeeded}</p>}
      <ul className="m-0 grid list-none p-0">
        <li className="grid gap-2 border-t border-border py-3">
          <span>Claude</span>
          <ClaudeAccounts operator={operator} snapshot={accounts?.claude} listLabel="Claude accounts" />
          <BalancerLink balancer="claude" balancers={balancers} />
        </li>
        <li className="grid gap-2 border-t border-border py-3">
          <span>Codex</span>
          <CodexAccounts operator={operator} snapshot={accounts?.codex} listLabel="Codex accounts" />
          <BalancerLink balancer="codex" balancers={balancers} />
          <GeminiKeys operator={operator} balancer="codex" />
        </li>
      </ul>
      <GeminiRow operator={operator} />
      <BalancerLink balancer="gemini" balancers={balancers} />
      <GatewayEndpoints operator={operator} />
      {reading.kind === "ready" ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{usageStatusText(reading, fleetLive)}</p>}
    </>
  );
}
