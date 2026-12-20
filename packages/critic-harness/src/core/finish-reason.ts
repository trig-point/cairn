export type ProviderFinishDisposition =
  | "clean"
  | "incomplete"
  | "truncated"
  | "unverified";

export function providerFinishDisposition(
  finishReason: string | null | undefined,
  verifiedStop: boolean,
): ProviderFinishDisposition {
  if (finishReason === "length") return "truncated";
  if (!verifiedStop) return "unverified";
  return finishReason === "stop" ? "clean" : "incomplete";
}
