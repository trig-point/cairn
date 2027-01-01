import { parseReviewSeatId } from "@cairn/contract";
import { isSeatProviderError, type CalibrationLaunch } from "@cairn/critic-harness";
import type { loadCalibrationPlan } from "./calibration-plan.ts";
import type { PanelEnvelope } from "./panel-envelope.ts";

type Seat = ReturnType<typeof loadCalibrationPlan>["panel"]["seats"][number];
export type CpuSample = { at: number; seats: Array<{ launch: CalibrationLaunch; cpuTime: string }> };
export type PanelResult = { run: string; code: number; envelope?: PanelEnvelope };

function seatReadings(panels: readonly PanelResult[], roster: readonly Seat[], solo: Record<string, number | null> | undefined) {
  return panels.flatMap(({ run, envelope }) => roster.map(seat => {
    const reading = envelope?.seats.find(result => result.id === seat.id);
    const status = reading?.outcome.status ?? "missing";
    const durationMs = reading?.durationMs ?? null;
    const reason = reading?.outcome && "reason" in reading.outcome ? reading.outcome.reason : null;
    const validReview = reading?.outcome.status === "reviewed" && Boolean(reading.outcome.text.trim());
    const overSolo = solo !== undefined && durationMs !== null && durationMs > solo[seat.id]!;
    return { ...seat, run, status, durationMs, reason, timedOut: reading?.timedOut ?? null,
      broken: !validReview || reading?.timedOut !== false || overSolo,
      providerError: seat.route !== "host" && isSeatProviderError(status, reason ?? ""),
      codexLoadBalancerError: parseReviewSeatId(seat.id, "review")?.provider === "codex" && /codex[- ]lb|load balancer/iu.test(reason ?? "") };
  }));
}

function startSpacing(launches: readonly CalibrationLaunch[]) {
  const starts = new Map<string, number>();
  for (const launch of launches) {
    if (launch.role === "seat" && launch.pid && launch.stamp !== null && !starts.has(launch.run)) starts.set(launch.run, launch.stamp);
  }
  const stamps = [...starts.values()].sort((left, right) => left - right);
  return { starts: Object.fromEntries(starts), gapsMs: stamps.slice(1).map((stamp, index) => stamp - stamps[index]!) };
}

export function evaluateCalibration(input: {
  panels: readonly PanelResult[]; roster: readonly Seat[]; solo?: Record<string, number | null>;
  launches: readonly CalibrationLaunch[]; samples: readonly CpuSample[]; overlap: number;
  concurrency: number; spacingMs: number; stoppedBy: string; expectedHead: string;
}) {
  const { panels, launches, samples, roster, solo } = input;
  const readings = seatReadings(panels, roster, solo);
  const spacing = startSpacing(launches);
  const observed = new Set(samples.flatMap(sample => sample.seats.map(seat => `${seat.launch.run}/${seat.launch.seat}`)));
  const reasons: string[] = [];
  if (input.stoppedBy !== "requested") reasons.push(input.stoppedBy);
  if (input.overlap < input.concurrency) reasons.push("overlap unproven");
  if (Object.keys(spacing.starts).length !== panels.length || spacing.gapsMs.some(gap => gap < input.spacingMs)) reasons.push("start spacing unproven");
  if (panels.some(panel => panel.code !== 0 || panel.envelope?.headSha !== input.expectedHead || panel.envelope.treeClean !== true))
    reasons.push("panel failed");
  if (readings.some(seat => !observed.has(`${seat.run}/${seat.id}`))) reasons.push("seat CPU samples missing");
  if (readings.some(seat => seat.broken)) reasons.push("seat failed or exceeded solo p99");
  const durations = solo ?? Object.fromEntries(roster.map(({ id }) => {
    const values = readings.filter(seat => seat.id === id && seat.durationMs !== null).map(seat => seat.durationMs!)
      .sort((left, right) => left - right);
    return [id, values[Math.ceil(values.length * 0.99) - 1] ?? null];
  }));
  return { passed: reasons.length === 0, reasons, soloP99Ms: durations, spacing, readings,
    errors: {
      gateway: readings.filter(seat => seat.route === "gateway" && seat.providerError).length,
      direct: readings.filter(seat => seat.route === "direct" && seat.providerError).length,
      codexLoadBalancer: readings.filter(seat => seat.codexLoadBalancerError).length,
    } };
}
