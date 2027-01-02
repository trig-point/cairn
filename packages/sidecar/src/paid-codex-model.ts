import type { IncomingMessage, ServerResponse } from "node:http";
import { GROK_ACCOUNT_NAME, GROK_MODELS, isGrokAccount, paidAccountLabel, type GrokModelId, type ProviderAccountsResult } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AgentPaidModelReadActionPayload, AgentPaidModelReadResult, ManagedRoute, UplinkActionName } from "@cairn/contract/fleet";
import { replySettings, savesCredentialsFromPage, verifySettingsOperator } from "./settings-http.ts";
import type { AccessAssertionVerifier } from "./access/index.ts";

export const PAID_MODELS_UNREAD = "The paid key's model list could not be read.";
export const GROK_MODELS_UNREAD = "The Grok account's model list could not be read.";
export const GROK_MODELS_PATH = "/settings/grok-models";

export type GrokModelsResult =
  | Readonly<{ status: "available"; models: readonly GrokModelId[] }>
  | Readonly<{ status: "unavailable"; reason: "not-configured" | "not-ready" | "unreachable" | "unsupported" | "read-failed" }>;

export type GrokModelsDispatch = (live: () => boolean) => Promise<GrokModelsResult | undefined>;

export async function paidCodexModelAnswer(name: string, read: () => Promise<AgentPaidModelReadResult> | undefined,
  onError: (error: unknown) => void): Promise<ManagedRoute | string> {
  let reading: AgentPaidModelReadResult | undefined;
  try {
    reading = await read();
  } catch (error: unknown) {
    onError(error);
  }
  if (reading?.answer === "served") return reading.route;
  if (reading?.answer === "not-served") return `${paidAccountLabel(name)} does not serve that model.`;
  return isGrokAccount(name) ? GROK_MODELS_UNREAD : PAID_MODELS_UNREAD;
}

/** Lists the known Grok models that the gateway currently serves while the Grok account is active. */
export function createGrokModelsDispatch({ relay, listGrok, readPaidModel, uplink, onDiagnostic }: Readonly<{
  relay: CairnConfig["modelRelay"];
  listGrok: (live: () => boolean) => Promise<ProviderAccountsResult | undefined>;
  readPaidModel: (nodeId: string, payload: AgentPaidModelReadActionPayload) => Promise<AgentPaidModelReadResult>;
  uplink: () => Readonly<{ actionCapabilitiesFor(nodeId: string): readonly UplinkActionName[] }> | undefined;
  onDiagnostic: (message: string) => void;
}>): GrokModelsDispatch {
  return async (live) => {
    if (relay === undefined || !relay.balancers.includes("gemini")) return { status: "unavailable", reason: "not-configured" };
    const account = await listGrok(live);
    if (account === undefined) return undefined;
    if (account.status !== "grok" || account.accountState !== "active") return { status: "unavailable", reason: "not-ready" };
    const { gatewayNodeId } = relay;
    const capabilities = uplink()?.actionCapabilitiesFor(gatewayNodeId) ?? [];
    if (!capabilities.includes("agent.paid-model.read")) {
      return { status: "unavailable", reason: capabilities.length === 0 ? "unreachable" : "unsupported" };
    }
    if (!live()) return undefined;
    const known = Object.keys(GROK_MODELS) as GrokModelId[];
    const readings = await Promise.all(known.map(async (model) => {
      try {
        return { model, answer: (await readPaidModel(gatewayNodeId, { name: GROK_ACCOUNT_NAME, model })).answer };
      } catch (error: unknown) {
        onDiagnostic(`Grok model check for ${model} on ${gatewayNodeId} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { model, answer: "unreadable" as const };
      }
    }));
    const models = readings.filter((reading) => reading.answer === "served").map((reading) => reading.model);
    if (models.length === 0 && readings.some((reading) => reading.answer === "unreadable")) {
      return { status: "unavailable", reason: "read-failed" };
    }
    return { status: "available", models };
  };
}

/** Operator-only same-origin POST route for the start form's Grok model list. */
export function createGrokModelsHandler(
  config: CairnConfig["sidecar"],
  dispatch: GrokModelsDispatch | undefined,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  if (dispatch === undefined) return () => false;
  const run = dispatch;
  const refused = { error: "Grok models request refused" };
  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const live = await verifySettingsOperator(request, verifier);
    if (!live()) return replySettings(response, 403, { error: "Operator sign-in required" });
    if (request.method !== "POST" || !await savesCredentialsFromPage(request, config.allowedOrigins, verifier)) {
      return replySettings(response, 403, refused);
    }
    const result = await run(live);
    if (result === undefined || !live()) {
      return replySettings(response, result === undefined ? 403 : 401, { error: "Operator sign-in required" });
    }
    replySettings(response, 200, result);
  }
  return (request, response) => {
    if (request.url !== GROK_MODELS_PATH) return false;
    void serve(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Grok models unavailable" });
    });
    return true;
  };
}
