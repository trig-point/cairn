import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { sampleLaneBenchmarkOs } from "@cairn/connector";
import { observeCalibrationProcesses, type CalibrationLaunch } from "@cairn/critic-harness";

const runTool = promisify(execFile);
export const calibrationNow = () => Number(process.hrtime.bigint() / 1_000_000n);

async function memoryPressure(signal: AbortSignal): Promise<number | null> {
  if (process.platform === "darwin") {
    const { stdout } = await runTool("/usr/bin/memory_pressure", ["-Q"], { signal, windowsHide: true });
    const free = /System-wide memory free percentage: (\d+)%/u.exec(stdout);
    return free ? 100 - Number(free[1]) : null;
  }
  const psi = await readFile("/proc/pressure/memory", { encoding: "utf8", signal });
  const full = /^full avg10=(\d+(?:\.\d+)?)/mu.exec(psi);
  return full ? Number(full[1]) : null;
}

export async function sampleCalibrationHost(signal: AbortSignal) {
  const [os, pressure] = await Promise.all([
    sampleLaneBenchmarkOs(signal), memoryPressure(signal).catch(() => null),
  ]);
  return { ...os, memoryPressure: pressure };
}

export function liveCalibrationSeats(launches: readonly CalibrationLaunch[]) {
  const seats = launches.filter(launch => launch.role === "seat" && launch.pid && launch.birth);
  if (seats.length === 0) return [];
  const live = new Set(observeCalibrationProcesses(seats, new Map()).live.map(row => row.birth));
  return seats.filter(launch => live.has(launch.birth!));
}

export async function seatCpuTimes(signal: AbortSignal) {
  const { stdout } = await runTool("/bin/ps", ["-Ao", "pid=,time="], { signal, windowsHide: true });
  const times = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const fields = /^\s*(\d+)\s+([\d.:-]+)\s*$/u.exec(line);
    if (fields) times.set(Number(fields[1]), fields[2]!);
  }
  return times;
}
