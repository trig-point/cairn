import { GEMINI_GATEWAY_REFUSALS, MUSE_GATEWAY_REFUSALS, type GeminiGatewayRefusalReason } from "@cairn/contract/fleet";
import type { LaunchRouteOutcome } from "./actions/launch-flags.ts";

/** The one way a Gemini or Muse gateway refusal is made, so every way out says the same sentence. */
export function geminiRefusal(reason: GeminiGatewayRefusalReason, kind: "gemini" | "muse" = "gemini"): Extract<LaunchRouteOutcome, { accepted: false }> {
  const sentence = (kind === "muse" ? MUSE_GATEWAY_REFUSALS : GEMINI_GATEWAY_REFUSALS)[reason];
  return {
    accepted: false,
    code: reason === "agy-never-opened" ? "gemini-never-opened" : "gateway-unreachable",
    reason: sentence,
    startCause: sentence,
    geminiGateway: true,
    gatewayFailure: reason === "gateway-unreachable" ? "unavailable" : "configuration",
  };
}
