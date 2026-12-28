import type { DiskSpace, MachineDisks } from "../machine-disk.ts";

export type MachineLoadSample = Readonly<{
  sequence: number;
  cpuBusy: number | null;
  cpuCount: number | null;
  loadAverage: readonly [number, number, number] | null;
  loadAverageUnsupported: boolean;
  memory: Readonly<{ freeBytes: number; totalBytes: number }> | null;
  /** Absent from an older connector and while no recent reading exists. */
  disks?: MachineDisks;
}>;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseSpace(value: unknown): DiskSpace | null {
  const { freeBytes, totalBytes } = record(value) ?? {};
  return Number.isSafeInteger(totalBytes) && Number.isSafeInteger(freeBytes)
    && nonnegative(totalBytes) && totalBytes > 0 && nonnegative(freeBytes) && freeBytes <= totalBytes ? { freeBytes, totalBytes } : null;
}

function parseDisks(value: unknown): { disks?: MachineDisks } {
  const disks = record(value);
  if (disks === undefined) return {};
  return { disks: { state: parseSpace(disks.state), ...(disks.lanes === undefined ? {} : { lanes: parseSpace(disks.lanes) }) } };
}

export function parseMachineLoad(value: unknown): MachineLoadSample | undefined {
  const sample = record(value);
  const sequence = sample?.sequence;
  if (sample === undefined || !nonnegative(sequence) || !Number.isSafeInteger(sequence) || sequence === 0) return undefined;
  const { cpuBusy, cpuCount, loadAverage, loadAverageUnsupported } = sample;
  return {
    sequence,
    cpuBusy: nonnegative(cpuBusy) && cpuBusy <= 1 ? cpuBusy : null,
    cpuCount: nonnegative(cpuCount) && cpuCount > 0 && Number.isSafeInteger(cpuCount) ? cpuCount : null,
    loadAverage: loadAverageUnsupported !== true && Array.isArray(loadAverage) && loadAverage.length === 3 && loadAverage.every(nonnegative)
      ? [loadAverage[0]!, loadAverage[1]!, loadAverage[2]!] : null,
    loadAverageUnsupported: loadAverageUnsupported === true,
    memory: parseSpace(sample.memory),
    ...parseDisks(sample.disks),
  };
}
