import { isGrokAccount, paidAccountLabel } from "@cairn/contract";
import type { AgentPaidModelReadResult, ManagedRoute } from "@cairn/contract/fleet";

export const PAID_MODELS_UNREAD = "The paid key's model list could not be read.";
export const GROK_MODELS_UNREAD = "The Grok account's model list could not be read.";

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
