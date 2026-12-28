import { createHash } from "node:crypto";

/** The same ID for the same case, so a repeated report finds the ask that is already there. */
export function roleFaultAskId(parts: readonly unknown[]): string {
  const digest = createHash("sha256").update(JSON.stringify(["role-fault", ...parts])).digest("hex");
  return [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join("-");
}
