import { useLocation, useNavigate, useRouteContext } from "@tanstack/react-router";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract";

import { useFleetSnapshot } from "../../features/fleet/index.ts";
import { BalancerLink, ResetNewsNotice, usageStatusText, useUsageReading } from "../../features/usage/index.tsx";
import { loginRedirectTarget, useOptionalAuth } from "../auth.ts";
import { UnauthenticatedState } from "../components/RouteStates.tsx";
import { Shell } from "../layout/Shell.tsx";
import { NeedsWebAddress } from "../../shared/components/NeedsWebAddress.tsx";

const headings: Record<ModelBalancerId, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini and Muse" };

export function UsagePage(): React.JSX.Element {
  const { usage } = useRouteContext({ from: "/_authenticated/usage" });
  const auth = useOptionalAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const fleet = useFleetSnapshot();
  const local = auth?.hostMode === "local";
  const reading = useUsageReading(local ? undefined : usage);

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

  // Absent while the page can't tell, which is never "none".
  const balancers = reading.kind === "ready" ? reading.balancers : undefined;
  const resetNews = reading.kind === "ready" ? reading.resetNews : undefined;
  const installed = balancers === undefined ? [] : MODEL_BALANCER_IDS.filter((balancer) => balancers[balancer] !== undefined);
  const status = reading.kind !== "ready" ? usageStatusText(reading, fleet.data?.transport.state === "live")
    : balancers === undefined ? "Usage unavailable"
      : installed.length === 0 ? "No shared accounts in use" : undefined;

  return (
    <Shell backToAgents railless center={(
      <div className="mx-auto grid w-full max-w-5xl gap-6 px-5 py-8 sm:px-8">
        <header className="border-b border-border pb-4">
          <h1 className="m-0 text-step-3 font-semibold tracking-tight">Usage</h1>
        </header>
        {local ? <NeedsWebAddress feature="Shared gateways" /> : (
          <>
            <ResetNewsNotice news={resetNews} />
            {status !== undefined ? <p role="status" className="m-0 text-ink-2">{status}</p> : installed.map((balancer) => (
              <section key={balancer} className="grid min-w-0 gap-3" aria-label={headings[balancer]}>
                <h2 className="m-0 text-step-1 font-semibold">{headings[balancer]}</h2>
                <BalancerLink balancer={balancer} balancers={balancers} />
              </section>
            ))}
          </>
        )}
      </div>
    )} />
  );
}
