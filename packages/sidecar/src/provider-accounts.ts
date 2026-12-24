import type { IncomingMessage, ServerResponse } from "node:http";
import {
  PROVIDER_ACCOUNTS_PATH, providerAccountsRequestSchema, providerSignInEnded,
  type ProviderAccountsRequest, type ProviderAccountsResult, type ProviderAccountsUnavailable,
} from "@cairn/contract";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import { readSettingsJson, replySettings, verifySettingsOperator } from "./settings-http.ts";

/** Inside the connector's 60 s budget cap, and past a change's read, send and read, at 10 s each. */
const PROVIDER_ACCOUNTS_DEADLINE_MILLISECONDS = 45_000;

export type ProviderAccountsDispatch = (request: ProviderAccountsRequest, live: () => boolean) => Promise<ProviderAccountsResult | undefined>;

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });

/** Sends a request to the gateway machine's connector; undefined when the operator's session ended before the send. */
export function createProviderAccountsDispatch({ relay, usage, authority, uplink }: Readonly<{
  relay: CairnConfig["modelRelay"];
  usage: NonNullable<CairnConfig["sidecar"]["providerUsage"]>["codex"];
  authority: () => MachineAuthorityRegistry;
  uplink: () => Readonly<{ actionCapabilitiesFor(nodeId: string): readonly UplinkActionName[] }> | undefined;
}>): ProviderAccountsDispatch {
  return async (request, live) => {
    if (relay === undefined || !relay.balancers.includes("codex")) return unavailable("not-configured");
    const { gatewayNodeId } = relay;
    if (usage?.mode === "explicit" && usage.nodeId !== gatewayNodeId) return unavailable("wrong-machine");
    const capabilities = uplink()?.actionCapabilitiesFor(gatewayNodeId) ?? [];
    // A machine that is away advertises nothing at all.
    if (!capabilities.includes("balancer.accounts")) return unavailable(capabilities.length === 0 ? "unreachable" : "unsupported");
    if (!live()) return undefined;
    const outcome = authority().dispatch(
      gatewayNodeId,
      { sessionKey: { nodeId: gatewayNodeId, sessionId: "provider-accounts" }, ownerId: "sidecar-provider-accounts", epoch: 0 },
      "balancer.accounts",
      request,
      { deadline: Deadline.after(PROVIDER_ACCOUNTS_DEADLINE_MILLISECONDS, monotonicNowMs), mutation: false },
    );
    if (outcome.kind === "refused") return unavailable("unreachable");
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") return settlement.result;
    // A change that left this host may have been made, whatever became of its reply.
    // A lost poll changed nothing either, so the page asks again.
    return request.op === "list" || request.op === "sign-in-status" ? unavailable("read-failed") : { status: "unconfirmed" };
  };
}

/** Takes only a Cloudflare Access operator: a bearer token, or a host with no verifier, is refused. */
export function createProviderAccountsHandler(
  config: CairnConfig["sidecar"], dispatch: ProviderAccountsDispatch, verifier: AccessAssertionVerifier | undefined,
  onDiagnostic: (message: string) => void = () => undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  const refused = { error: "Provider accounts request refused" };

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (verifier === undefined) return replySettings(response, 403, { error: "Operator sign-in required" });
    const live = await verifySettingsOperator(request, config, verifier);
    if (!live()) return replySettings(response, 403, { error: "Operator sign-in required" });
    const origin = request.headers.origin;
    const sameOrigin = origin?.startsWith("https://") === true
      && config.allowedOrigins.some((allowed) => canonicalBrowserOrigin(allowed) === origin);
    if (request.method !== "POST" || !sameOrigin) return replySettings(response, 403, refused);
    const parsed = providerAccountsRequestSchema.safeParse(await readSettingsJson(request));
    if (!parsed.success) return replySettings(response, 400, refused);
    const { balancer, op } = parsed.data;
    // A sign-in is polled every few seconds, so of its polls only an end is logged.
    const poll = op === "sign-in-status";
    if (!poll) onDiagnostic(`provider accounts: ${balancer} ${op} requested`);
    let outcome = "failed";
    let ended = false;
    try {
      const result = await dispatch(parsed.data, live);
      if (result === undefined || !live()) {
        outcome = "operator session ended";
        return replySettings(response, 403, { error: "Operator sign-in required" });
      }
      ended = providerSignInEnded(result);
      outcome = result.status === "available" ? "ok" : result.status === "unavailable" ? result.reason : result.status;
      replySettings(response, 200, result);
    } finally {
      if (!poll || ended) onDiagnostic(`provider accounts: ${balancer} ${op} answered: ${outcome}`);
    }
  }

  return (request, response) => {
    if (request.url !== PROVIDER_ACCOUNTS_PATH) return false;
    void serve(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Provider accounts unavailable" });
    });
    return true;
  };
}
