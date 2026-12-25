import { GEMINI_GATEWAY_REFUSALS, type GeminiGatewayRefusalReason } from "@cairn/contract/fleet";
import type { LaunchRouteOutcome } from "./actions/launch-flags.ts";

/** The one way a Gemini gateway refusal is made, so every way out says the same sentence. */
export function geminiRefusal(reason: GeminiGatewayRefusalReason): Extract<LaunchRouteOutcome, { accepted: false }> {
  const sentence = GEMINI_GATEWAY_REFUSALS[reason];
  return {
    accepted: false,
    code: reason === "agy-never-opened" ? "gemini-never-opened" : "gateway-unreachable",
    reason: sentence,
    startCause: sentence,
    geminiGateway: true,
    gatewayFailure: reason === "gateway-unreachable" ? "unavailable" : "configuration",
  };
}
