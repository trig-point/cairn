import { cpus, freemem, loadavg, totalmem } from "node:os";
import type { MachineDisks } from "@cairn/contract";
import { parseMachineLoad, type MachineLoadSample } from "@cairn/contract/fleet";

type CpuTimes = ReturnType<typeof cpus>[number]["times"];

function read<Value>(probe: () => Value): Value | undefined {
  try { return probe(); } catch { return undefined; }
}

function cpuBusy(previous: readonly CpuTimes[], current: readonly CpuTimes[]): number | null {
  if (previous.length !== current.length) return null;
  let total = 0;
  let idle = 0;
  for (const [index, next] of current.entries()) {
    const before = previous[index]!;
    for (const field of ["user", "nice", "sys", "idle", "irq"] as const) {
      const delta = next[field] - before[field];
      if (!Number.isFinite(delta) || delta < 0 || before[field] < 0) return null;
      total += delta;
      if (field === "idle") idle += delta;
    }
  }
  return Number.isFinite(total) && total > 0 ? (total - idle) / total : null;
}

export function machineLoadSampler(os = { cpus, freemem, loadavg, totalmem, platform: process.platform },
  readDisks: () => MachineDisks | undefined = () => undefined): () => MachineLoadSample {
  let sequence = 0;
  let previous: readonly CpuTimes[] = [];
  return () => {
    const current = read(os.cpus)?.map(({ times }) => times) ?? [];
    const busy = cpuBusy(previous, current);
    previous = current;
    const loadAverageUnsupported = os.platform === "win32";
    return parseMachineLoad({
      sequence: ++sequence,
      cpuBusy: busy,
      cpuCount: current.length,
      loadAverage: loadAverageUnsupported ? null : read(os.loadavg),
      loadAverageUnsupported,
      memory: { freeBytes: read(os.freemem), totalBytes: read(os.totalmem) },
      disks: readDisks(),
    })!;
  };
}
