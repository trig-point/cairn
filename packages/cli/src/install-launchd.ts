import { createLaunchdServiceManager, type LaunchdServiceOptions, type ServiceManager } from "@cairn/host-service";
import { MEMBER_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import type { ServicePlan } from "./host-install-record.ts";

export function createCairnLaunchdManager(options: LaunchdServiceOptions, prefix = MEMBER_INSTALL_SERVICE_PREFIX, requested = false) {
  return createLaunchdServiceManager({ ...options, boot: { labels: [`${prefix}connector`, `${prefix}herdr`], requested } });
}

export async function checkLaunchdServiceChanges(manager: ServiceManager, plans: readonly ServicePlan[]): Promise<string | undefined> {
  if (manager.preflight === undefined) return undefined;
  for (const { operation, spec, definitions } of plans) {
    if (operation === "skip") continue;
    const problem = await manager.preflight(spec.target, definitions);
    if (problem !== undefined) return problem;
  }
  return undefined;
}
