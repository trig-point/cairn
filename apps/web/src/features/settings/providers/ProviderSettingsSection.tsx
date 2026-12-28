import { PROVIDERS_SECTION_ID } from "@cairn/contract/review-panel";
import type { UsageReader } from "../../transport/index.ts";
import { usageStatusText, useUsageReading } from "../../usage/index.tsx";
import { ClaudeAccounts } from "./ClaudeAccounts.tsx";
import { CodexAccounts } from "./CodexAccounts.tsx";
import { GatewayEndpoints } from "./GatewayEndpoints.tsx";
import { GeminiKeys } from "./GeminiKeys.tsx";
import { GeminiRow } from "./GoogleAccounts.tsx";

export function ProviderSettingsSection({ accessSession = false, usage, fleetLive }: {
  readonly accessSession?: boolean;
  readonly usage: UsageReader | undefined;
  readonly fleetLive: boolean;
}): React.JSX.Element {
  const reading = useUsageReading(usage);
  const accounts = reading.kind === "ready" ? reading.providers : undefined;

  return (
    <section id={PROVIDERS_SECTION_ID} className="grid gap-3 border border-border-strong p-5 sm:p-7" aria-labelledby="providers-heading">
      <h2 id="providers-heading" className="m-0 text-step-1 font-semibold">Providers</h2>
      <ul className="m-0 grid list-none p-0">
        <li className="grid gap-2 border-t border-border py-3">
          <span>Claude</span>
          <ClaudeAccounts operator={accessSession} snapshot={accounts?.claude} listLabel="Claude accounts" />
        </li>
        <li className="grid gap-2 border-t border-border py-3">
          <span>Codex</span>
          <CodexAccounts operator={accessSession} snapshot={accounts?.codex} listLabel="Codex accounts" />
          <GeminiKeys operator={accessSession} balancer="codex" />
        </li>
      </ul>
      <GeminiRow operator={accessSession} />
      <GatewayEndpoints operator={accessSession} />
      {reading.kind === "ready" ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{usageStatusText(reading, fleetLive)}</p>}
    </section>
  );
}
