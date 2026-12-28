import { useLocation, useNavigate, useRouteContext } from "@tanstack/react-router";
import type { UsageProviderState } from "@cairn/contract";

import { useFleetSnapshot } from "../../features/fleet/index.ts";
import { GeminiAccounts, MuseAccount, ProviderAccounts, usageStatusText, useUsageReading } from "../../features/usage/index.tsx";
import { Button } from "../../shared/ui/button.tsx";
import { loginRedirectTarget, useOptionalAuth } from "../auth.ts";
import { UnauthenticatedState } from "../components/RouteStates.tsx";
import { Shell } from "../layout/Shell.tsx";

function Provider({ name, provider }: { name: string; provider: UsageProviderState }): React.JSX.Element {
  return (
    <section className="grid min-w-0 gap-3" aria-label={name}>
      <h2 className="m-0 text-step-1 font-semibold">{name}</h2>
      <ProviderAccounts provider={provider} />
    </section>
  );
}

export function UsagePage(): React.JSX.Element {
  const { usage } = useRouteContext({ from: "/_authenticated/usage" });
  const auth = useOptionalAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const fleet = useFleetSnapshot();
  const reading = useUsageReading(usage);

  if (fleet.data?.transport.state === "unauthenticated") {
    return (
      <UnauthenticatedState
        reason={fleet.data.transport.reason}
        onSignInAgain={() => {
          void navigate({ to: "/login", search: { redirect: loginRedirectTarget(location.href) }, replace: true })
            .then(() => auth?.forgetToken?.());
        }}
      />
    );
  }

  // Every provider without a gateway: nothing is wrong, so one line stands for the whole page.
  const noShared = reading.kind === "ready" && reading.providers.claude.status === "unconfigured"
    && reading.providers.codex.status === "unconfigured" && (reading.gemini?.status ?? "not-installed") === "not-installed"
    && (reading.muse === undefined || (reading.muse.status === "unavailable" && ["no-machine", "not-installed"].includes(reading.muse.reason)));

  return (
    <Shell backToAgents railless center={(
      <div className="mx-auto grid w-full max-w-5xl gap-6 px-5 py-8 sm:px-8">
        <header className="flex items-end justify-between gap-4 border-b border-border pb-4">
          <h1 className="m-0 text-step-3 font-semibold tracking-tight">Usage</h1>
          <Button type="button" variant="outline" onClick={usage?.refresh} disabled={usage === undefined}>Refresh</Button>
        </header>
        {noShared ? <p role="status" className="m-0 text-ink-2">No shared accounts in use</p> : reading.kind === "ready" ? (
          <>
            <Provider name="Claude" provider={reading.providers.claude} />
            <Provider name="Codex" provider={reading.providers.codex} />
            <section className="grid min-w-0 gap-3" aria-label="Gemini">
              <h2 className="m-0 text-step-1 font-semibold">Gemini</h2>
              <GeminiAccounts gemini={reading.gemini} />
            </section>
            <section className="grid min-w-0 gap-3" aria-label="Muse">
              <h2 className="m-0 text-step-1 font-semibold">Muse</h2>
              <MuseAccount muse={reading.muse} />
            </section>
          </>
        ) : <p role="status" className="m-0 text-ink-2">{usageStatusText(reading, fleet.data?.transport.state === "live")}</p>}
      </div>
    )} />
  );
}
