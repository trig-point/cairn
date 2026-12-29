import type { AgentPaidModelReadResult, ManagedRoute } from "@cairn/contract/fleet";

export const PAID_MODELS_UNREAD = "The paid key's model list could not be read.";

export async function paidCodexModelAnswer(read: () => Promise<AgentPaidModelReadResult> | undefined,
  onError: (error: unknown) => void): Promise<ManagedRoute | string> {
  let reading: AgentPaidModelReadResult | undefined;
  try {
    reading = await read();
  } catch (error: unknown) {
    onError(error);
  }
  if (reading?.answer === "served") return reading.route;
  return reading?.answer === "not-served" ? "This paid key does not serve that model." : PAID_MODELS_UNREAD;
}
