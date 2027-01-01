import type { IncomingMessage, ServerResponse } from "node:http";
import {
  PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_REFUSED, PROVIDER_ACCOUNTS_PATH, SAVE_PROVIDER_KEY, providerAccountsRequestSchema, providerSignInEnded,
  type ProviderAccountsRequest, type ProviderAccountsResult, type ProviderAccountsUnavailable,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { transportDebugEnabled } from "@cairn/host-service";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { GatewayPause, GatewayWrite } from "./gateway-pause.ts";
import { readSettingsJson, replySettings, savesCredentialsFromPage, verifySettingsOperator } from "./settings-http.ts";
import { personCheckContentDigest, parsePersonProof, personCheckEnabled, personCheckCompleted, requirePersonFor } from "./person-check-http.ts";

/** Inside the connector's 60 s budget cap, and past a change's read, send and read, at 10 s each. */
export const PROVIDER_ACCOUNTS_DEADLINE_MILLISECONDS = 45_000;

export type ProviderAccountsDispatch = (request: ProviderAccountsRequest, live: () => boolean) => Promise<ProviderAccountsResult | undefined>;

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });

/** Sends a request to the gateway machine's connector; undefined when the operator's session ended before the send. */
export function createProviderAccountsDispatch({ relay, usage, authority, uplink, onAccountsAdded, pause, debugEnabled = transportDebugEnabled }: Readonly<{
  relay: CairnConfig["modelRelay"];
  usage: NonNullable<CairnConfig["sidecar"]["providerUsage"]>["codex"];
  authority: () => MachineAuthorityRegistry;
  uplink: () => Readonly<{ actionCapabilitiesFor(nodeId: string): readonly UplinkActionName[]; takesGoogleSignIn?(nodeId: string): boolean }> | undefined;
  onAccountsAdded: (balancer: ProviderAccountsRequest["balancer"]) => void;
  debugEnabled?: () => boolean;
  pause?: GatewayPause;
}>): ProviderAccountsDispatch {
  const send = async (request: ProviderAccountsRequest, live: () => boolean, held: GatewayWrite | undefined): Promise<ProviderAccountsResult | undefined> => {
    // Two reasons: without a gateway agents use their own sign-in, and a kind a gateway leaves out starts nowhere.
    if (relay === undefined) return unavailable("not-configured");
    if (!relay.balancers.includes(request.balancer)) return unavailable("not-in-gateway");
    const { gatewayNodeId } = relay;
    // Only codex-lb's login is read beside its usage, so only its usage machine is held to the gateway.
    if (request.balancer === "codex" && usage?.mode === "explicit" && usage.nodeId !== gatewayNodeId) return unavailable("wrong-machine");
    const capabilities = uplink()?.actionCapabilitiesFor(gatewayNodeId) ?? [];
    // A machine that is away advertises nothing at all.
    if (!capabilities.includes("balancer.accounts")) return unavailable(capabilities.length === 0 ? "unreachable" : "unsupported");
    // A Google paste holds a code: not with transport debug on here, and only to a connector that said it can take it.
    const signsIn = request.balancer === "gemini" && !["list", "remove", "claim-grok"].includes(request.op);
    if (signsIn && (debugEnabled() || uplink()?.takesGoogleSignIn?.(gatewayNodeId) !== true)) return unavailable("unsafe-link");
    if (!live()) return undefined;
    const outcome = authority().dispatch(
      gatewayNodeId,
      { sessionKey: { nodeId: gatewayNodeId, sessionId: "provider-accounts" }, ownerId: "sidecar-provider-accounts", epoch: 0 },
      "balancer.accounts",
      request,
      { deadline: Deadline.after(PROVIDER_ACCOUNTS_DEADLINE_MILLISECONDS, monotonicNowMs), mutation: false },
    );
    if (outcome.kind === "refused") return unavailable("unreachable");
    held?.left();
    const { settlement } = await outcome.settled;
    // A change that left this host may have been made, whatever became of its reply.
    // A lost poll changed nothing either, so the page asks again.
    const result: ProviderAccountsResult = settlement.outcome === "ok" ? settlement.result
      : request.op === "list" || request.op === "sign-in-status" ? unavailable("read-failed") : { status: "unconfirmed" };
    // An unconfirmed add or sign-in may have happened too.
    if ((result.status === "done" || result.status === "unconfirmed") && !["rename", "remove", "claim-grok"].includes(request.op)) {
      onAccountsAdded(request.balancer);
    }
    return result;
  };
  return async (request, live) => {
    if (pause === undefined || request.op === "usage") return await send(request, live, undefined);
    if (request.op === "list") return await pause.explain(await send(request, live, undefined));
    const held = await pause.begin("accounts", PROVIDER_ACCOUNTS_DEADLINE_MILLISECONDS);
    if (held === undefined) return unavailable("moving");
    try { return await send(request, live, held); }
    finally { held.end(); }
  };
}

/** Requires a person signed in at the host's own address or through Cloudflare Access. */
export function createOperatorPostHandler<
  Request extends Readonly<{ balancer: string; op: string }>, Result extends Readonly<{ status: string; reason?: string }>,
>(
  config: CairnConfig["sidecar"], { path, schema, label, dispatch, poll, guardedAction, requirePersonCheck }: Readonly<{
    path: string;
    schema: Readonly<{ safeParse(value: unknown): { success: true; data: Request } | { success: false } }>;
    label: string;
    dispatch: (request: Request, live: () => boolean) => Promise<Result | undefined>;
    guardedAction?: (request: Request) => string | undefined;
    requirePersonCheck?: (request: Request) => boolean;
    /** An operation the page repeats every few seconds, so of its requests only an end is logged. */
    poll?: Readonly<{ op: Request["op"]; ended: (result: Result) => boolean }>;
  }>, verifier: AccessAssertionVerifier | undefined, onDiagnostic: (message: string) => void,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  const refused = { error: `${label} request refused` };
  const diagnosticName = label.toLowerCase();

  async function dispatchGuarded(request: IncomingMessage, input: Request, live: () => boolean) {
    if (requirePersonCheck?.(input) === true && !personCheckEnabled(verifier)) return { refusal: PERSON_CHECK_REFUSED };
    const action = personCheckEnabled(verifier) ? guardedAction?.(input) : undefined;
    if (action === undefined) return { result: await dispatch(input, live) };
    const header = request.headers[PERSON_CHECK_PROOF_HEADER];
    const proof = parsePersonProof(typeof header === "string" ? header : undefined);
    if (header !== undefined && proof === undefined) return { refusal: "refused" };
    let result: Result | undefined;
    let expired = false;
    const checked = await requirePersonFor(request, verifier, action, personCheckContentDigest(input), proof,
      async personLive => {
        result = await dispatch(input, () => {
          if (!live()) return false;
          expired = !personLive();
          return !expired;
        });
      });
    if (result === undefined && expired) return { refusal: PERSON_CHECK_REFUSED };
    return personCheckCompleted(checked) ? { result } : { refusal: checked.outcome, message: "message" in checked ? checked.message : undefined };
  }

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const live = await verifySettingsOperator(request, verifier);
    if (!live()) return replySettings(response, 403, { error: "Operator sign-in required" });
    if (request.method !== "POST" || !await savesCredentialsFromPage(request, config.allowedOrigins, verifier)) return replySettings(response, 403, refused);
    const parsed = schema.safeParse(await readSettingsJson(request));
    if (!parsed.success) return replySettings(response, 400, refused);
    if (!live()) return replySettings(response, 403, { error: "Operator sign-in required" });
    const { balancer, op } = parsed.data;
    const polled = op === poll?.op;
    if (!polled) onDiagnostic(`${diagnosticName}: ${balancer} ${op} requested`);
    let outcome = "failed";
    let ended = false;
    try {
      const { result, refusal, message } = await dispatchGuarded(request, parsed.data, live);
      if (refusal !== undefined) { outcome = refusal; return replySettings(response, 403, { ...refused, reason: PERSON_CHECK_REFUSED, message }); }
      if (result === undefined || !live()) {
        outcome = "operator session ended";
        // 400 and 403 say nothing was sent. After a result it may have been, so the answer is 401.
        return replySettings(response, result === undefined ? 403 : 401, { error: "Operator sign-in required" });
      }
      ended = polled && poll.ended(result);
      outcome = result.status === "available" ? "ok" : result.status === "unavailable" ? result.reason ?? result.status : result.status;
      replySettings(response, 200, result);
    } finally {
      if (!polled || ended || outcome === "failed") onDiagnostic(`${diagnosticName}: ${balancer} ${op} answered: ${outcome}`);
    }
  }

  return (request, response) => {
    if (request.url !== path) return false;
    void serve(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: `${label} unavailable` });
    });
    return true;
  };
}

export function createProviderAccountsHandler(
  config: CairnConfig["sidecar"], dispatch: ProviderAccountsDispatch, verifier: AccessAssertionVerifier | undefined,
  onDiagnostic: (message: string) => void = () => undefined,
) {
  return createOperatorPostHandler(config, {
    // "usage" is the host's own read for usage.get; no browser asks for it.
    path: PROVIDER_ACCOUNTS_PATH, schema: providerAccountsRequestSchema.refine((request) => request.op !== "usage" && request.op !== "muse-usage"),
    label: "Provider accounts", dispatch,
    guardedAction: request => request.op === "claim-grok" ? SAVE_PROVIDER_KEY : undefined,
    requirePersonCheck: request => request.op === "claim-grok",
    poll: { op: "sign-in-status", ended: providerSignInEnded },
  }, verifier, onDiagnostic);
}
