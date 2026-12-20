import { chmod } from "node:fs/promises";
import { PrivateDirectoryRefusal, type PrivateDirectoryPlan } from "@cairn/host-service";
import type { DirectoryProtection } from "../../src/corpus-private-directories.ts";

/** An explicit grant as `planPrivateDirectory` names it, for refusal tests. */
export const EXPLICIT_GRANT_REASON = "it has an explicit entry Cairn did not write: allow S-1-5-21-1111111111-2222222222-3333333333-1002 access 0x1301bf flags 0x3";

/**
 * Behaves as `protectPrivateDirectory` does on Windows: a planned protect is written once and then reads back unchanged,
 * and a refusal throws before anything is written. The write is a chmod to 0700, so the POSIX private check this test
 * host runs sees the repair. `plans` overrides one path; `reset` changes every other path.
 */
export function scriptedDirectoryProtection(initial: PrivateDirectoryPlan = { kind: "protect" }) {
  let fallback = initial;
  const plans = new Map<string, PrivateDirectoryPlan>();
  const childControl = new Map<string, string>();
  const protectedPaths: string[] = [];
  const planFor = (path: string) => plans.get(path) ?? fallback;
  const protection: DirectoryProtection = {
    plan: (path) => Promise.resolve(planFor(path)),
    protect: async (path) => {
      const plan = planFor(path);
      if (plan.kind === "refuse") throw new PrivateDirectoryRefusal(path, plan.reason, plan.refusal);
      plans.set(path, { kind: "unchanged" });
      if (plan.kind === "unchanged") return "unchanged";
      await chmod(path, 0o700);
      protectedPaths.push(path);
      return "protected";
    },
    childControl: (path) => Promise.resolve(childControl.get(path)),
  };
  return {
    protection,
    plans,
    childControl,
    protectedPaths,
    reset(plan: PrivateDirectoryPlan): void { fallback = plan; plans.clear(); protectedPaths.length = 0; },
  };
}
