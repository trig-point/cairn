import type { WebhookRouteDecision } from "../webhook-route-plan.ts";
import type { SetupAnswers } from "../setup-answer-schema.ts";
import type { SetupCheck, SetupContext, SetupStep } from "../setup-runner.ts";
import { checkWebhookAccess } from "./cloudflare-resources.ts";
import type { CloudflareReadiness } from "./cloudflare-steps.ts";

/** Plans the install config these answers would write and returns the route decision made over it; writes nothing. */
export type PlannedWebhookRoute = (context: SetupContext<SetupAnswers>, signal: AbortSignal) => Promise<WebhookRouteDecision>;

/** Check-only step: a refusal here stops setup before the tunnel step writes anything. */
export function webhookRouteStep(readiness: (zoneName: string, signal?: AbortSignal) => Promise<CloudflareReadiness>, planned: PlannedWebhookRoute): SetupStep<SetupAnswers> {
  return {
    id: "cloudflare-webhook-route",
    applies: ({ answers }) => answers.role === "host",
    check: async (context, signal): Promise<SetupCheck> => {
      if (context.answers.cloudflare?.webhookHostname === undefined) return { state: "done-and-ours" };
      const decision = await planned(context, signal);
      if ("refused" in decision) return { state: "conflicting", reason: decision.refused };
      if (decision.route === undefined) return { state: "unknown", reason: "Cannot plan the webhook route." };
      const access = await checkWebhookAccess(await readiness(context.answers.cloudflare.domain, signal), decision.route.hostname, signal);
      return access.state === "done-and-ours" ? { state: "done-and-ours" } : access.state === "absent" ? { state: "unknown", reason: access.reason } : access;
    },
    action: () => Promise.reject(new Error("Fix the webhook route before setup writes anything.")),
  };
}
