import { isMissingOperatorEmailHealth, SIDECAR_HEALTHZ_PATH } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";

export async function sidecarReachable(config: CairnConfig, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`http://${config.sidecar.bindHost}:${config.sidecar.port}${SIDECAR_HEALTHZ_PATH}`, { signal });
    return response.status === 200 || await isMissingOperatorEmailHealth(response);
  } catch { return false; }
}
