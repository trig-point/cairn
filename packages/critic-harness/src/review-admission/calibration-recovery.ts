import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_CALIBRATION_RESULTS_DIRECTORY } from "@cairn/contract/host-state-list";
import { fileStamp, privateCredentialDirectory, privateCredentialFile, readBounded, verifyPrivateAccess } from "../seat-credential.ts";

type Thresholds = { minLoad: number; maxLoad: number; minFreeBytes: number; maxSwapBytes: number; maxMemoryPressure: number };
type HostSample = { load: number; freeBytes: number; swapBytes: number | null; memoryPressure: number | null };
export type RecoveryProbe = (signal: AbortSignal) => Promise<HostSample>;

function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

export function validCalibrationThresholds(plan: Partial<Thresholds>): plan is Thresholds {
  return bounded(plan.minLoad, 0, 10_000) && bounded(plan.maxLoad, plan.minLoad, 10_000) &&
    Number.isSafeInteger(plan.minFreeBytes) && bounded(plan.minFreeBytes, 1, Number.MAX_SAFE_INTEGER) &&
    Number.isSafeInteger(plan.maxSwapBytes) && bounded(plan.maxSwapBytes, 0, Number.MAX_SAFE_INTEGER) &&
    bounded(plan.maxMemoryPressure, 0, 100);
}

export function readRecoveryPlan(directory: string, node: string, step: { id: string; approval: string; recovery_ms: number }) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(step.id) || !step.approval.trim() ||
    !Number.isSafeInteger(step.recovery_ms) || !bounded(step.recovery_ms, 1, 600_000)) return undefined;
  try {
    const root = join(directory, REVIEW_CALIBRATION_RESULTS_DIRECTORY);
    const stepDir = join(root, step.id);
    privateCredentialDirectory(root);
    privateCredentialDirectory(stepDir);
    const path = join(stepDir, "plan.json");
    const limit = 64 * 1024;
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stamp = fileStamp(privateCredentialFile(file, limit));
      verifyPrivateAccess(path);
      const contents = readBounded(file, limit);
      if (fileStamp(privateCredentialFile(file, limit)) !== stamp ||
        fileStamp(lstatSync(path, { bigint: true })) !== stamp) return undefined;
      const plan = JSON.parse(contents) as Partial<Thresholds & { node: string; approval: string; recoveryMs: number }> | null;
      if (plan?.node !== node || plan.approval !== step.approval || plan.recoveryMs !== step.recovery_ms ||
        !validCalibrationThresholds(plan)) return undefined;
      return { plan, identity: stamp + ":" + createHash("sha256").update(contents).digest("hex") };
    } finally { closeSync(file); }
  } catch { return undefined; }
}

export function recoveredHost(sample: HostSample, limits: Thresholds): boolean {
  return bounded(sample.load, 0, limits.maxLoad) && bounded(sample.freeBytes, limits.minFreeBytes, Number.MAX_SAFE_INTEGER) &&
    bounded(sample.swapBytes, 0, limits.maxSwapBytes) && bounded(sample.memoryPressure, 0, limits.maxMemoryPressure);
}
