import { createHash } from "node:crypto";
import type { GatewayKeyReport, GatewayKeysReconcileActionResult } from "@cairn/contract/fleet";
import { withWindowsScriptSignal } from "@cairn/host-service";
import type { BalancerKeyAdmin, BalancerKeyOutcome, GatewayKeyActionDeadline } from "./balancer-keys.ts";
import { readClientKey, type ClientKeyRead } from "./client-key.ts";
import { writeClientKey, type ClientKeyWriteOptions } from "./key-file.ts";

export type GatewayKeyActionName = "gateway.key.issue" | "gateway.key.store" | "gateway.keys.reconcile";

/** What the action executor calls for the three gateway key actions. */
export type GatewayKeyActions = Readonly<{
  stop(): Promise<void>;
  serves(action: GatewayKeyActionName): boolean;
  /** For the hello and heartbeat: the key file's fingerprint, read at call time. Never a key. */
  keyReport(): GatewayKeyReport;
  issue(nodeId: string, inUseFingerprint?: string, deadline?: GatewayKeyActionDeadline, only?: "gemini"): Promise<BalancerKeyOutcome<string>>;
  /** The fingerprint of the key file as read back, or undefined when it was not written. */
  store(key: string, deadline?: GatewayKeyActionDeadline): Promise<string | undefined>;
  reconcile(admitted: readonly string[], generation?: number, deadline?: GatewayKeyActionDeadline): Promise<BalancerKeyOutcome<GatewayKeysReconcileActionResult>>;
}>;

export type MachineGatewayKeysOptions = Readonly<{
  nodeId: string;
  clientKeyPath: string;
  /** Present only on the gateway machine, which alone mints and removes keys. */
  admin?: BalancerKeyAdmin;
  write?: ClientKeyWriteOptions;
  readKey?: (path: string) => ClientKeyRead;
}>;

export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Every gateway machine and client stores its own key; only the gateway machine issues and
 * reconciles. Stores run one at a time.
 */
export function machineGatewayKeys(options: MachineGatewayKeysOptions): GatewayKeyActions {
  const { admin } = options;
  const readKey = options.readKey ?? ((path: string) => readClientKey(path, options.write?.platform));
  let stores: Promise<unknown> = Promise.resolve();
  const store = async (key: string): Promise<string | undefined> => {
    if (!await writeClientKey(options.clientKeyPath, key, options.write)) return undefined;
    const reading = readKey(options.clientKeyPath);
    return reading.kind === "read" ? keyFingerprint(reading.key) : undefined;
  };
  return {
    stop: () => admin?.stop() ?? Promise.resolve(),
    serves: (action) => action === "gateway.key.store" || admin !== undefined,
    keyReport: () => {
      const reading = readKey(options.clientKeyPath);
      if (reading.kind === "read") return { state: "present", fingerprint: keyFingerprint(reading.key) };
      return { state: reading.reason === "gateway-key-missing" ? "missing" : "unsafe" };
    },
    issue: async (nodeId, inUseFingerprint, deadline, only) => admin === undefined ? { kind: "refused", code: "not-gateway" } : await admin.issue(nodeId, inUseFingerprint, deadline, only),
    store: async (key, deadline) => {
      const run = stores.then(() => {
        const remaining = Math.floor(deadline?.remainingMs() ?? Infinity);
        if (remaining <= 0 || deadline?.replyExpired()) return undefined;
        if (deadline === undefined || (options.write?.platform ?? process.platform) !== "win32") return store(key);
        return withWindowsScriptSignal(AbortSignal.timeout(remaining), () => store(key));
      });
      stores = run.then(() => undefined, () => undefined);
      return await run;
    },
    reconcile: async (admitted, generation, deadline) => admin === undefined
      ? { kind: "refused", code: "not-gateway" }
      : await admin.reconcile(admitted, options.nodeId, generation, deadline),
  };
}
